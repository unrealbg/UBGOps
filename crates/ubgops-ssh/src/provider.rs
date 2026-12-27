use crate::{
    KnownHosts,
    bounded_io::{CancellableStream, bounded},
    error::{HandlerError, io_error, transport_error},
    handler::Client,
    known_hosts::canonical_endpoint,
    session::{OUTPUT_LIMIT, SshSession},
};
use russh::{
    client,
    keys::{PrivateKeyWithHashAlg, decode_secret_key},
};
use std::{
    sync::{Arc, atomic::AtomicBool},
    time::Duration,
};
use tokio::{
    net::{TcpStream, lookup_host},
    sync::Mutex,
};
use tokio_util::sync::CancellationToken;
use ubgops_model::{AppError, AuthenticationMethod, ErrorCode, Host, PrivateKeyFormat};
use ubgops_secrets::Credential;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const AUTH_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_PRIVATE_KEY_BYTES: usize = 65_536;

/// Validates an OpenSSH or PEM private key without retaining or logging secret material.
/// Returns `(format, encrypted)`.
pub fn inspect_private_key(material: &str) -> Result<(PrivateKeyFormat, bool), AppError> {
    if material.is_empty() || material.len() > MAX_PRIVATE_KEY_BYTES || material.contains('\0') {
        return Err(AppError::new(
            ErrorCode::Validation,
            "The selected file is not a valid SSH private key (must be non-empty UTF-8 text up to 64 KiB).",
        ));
    }
    let mut header_kind: Option<(PrivateKeyFormat, bool, &str)> = None;
    let mut has_matching_footer = false;
    let mut body = String::new();
    let mut saw_body_line = false;
    let mut proc_type_encrypted = false;
    for raw_line in material.lines() {
        let line = raw_line.trim();
        if let Some((_, _, label)) = header_kind {
            if let Some(end_label) = line
                .strip_prefix("-----END ")
                .and_then(|rest| rest.strip_suffix("-----"))
            {
                if end_label == label {
                    has_matching_footer = true;
                }
                break;
            }
            if !saw_body_line && line.starts_with("Proc-Type:") && line.contains("ENCRYPTED") {
                proc_type_encrypted = true;
                continue;
            }
            if !saw_body_line && line.contains(':') {
                continue;
            }
            if !line.is_empty() {
                saw_body_line = true;
                body.push_str(line);
            }
        } else if let Some(inner) = line
            .strip_prefix("-----BEGIN ")
            .and_then(|rest| rest.strip_suffix("-----"))
        {
            if inner == "OPENSSH PRIVATE KEY" {
                header_kind = Some((PrivateKeyFormat::Openssh, false, inner));
            } else if inner == "ENCRYPTED PRIVATE KEY" {
                header_kind = Some((PrivateKeyFormat::Pem, true, inner));
            } else if inner == "PRIVATE KEY"
                || inner == "EC PRIVATE KEY"
                || inner == "RSA PRIVATE KEY"
                || inner == "DSA PRIVATE KEY"
            {
                header_kind = Some((PrivateKeyFormat::Pem, false, inner));
            }
        }
    }
    let Some((format, header_encrypted, _)) = header_kind else {
        return Err(AppError::new(
            ErrorCode::Validation,
            "The selected file is not a supported OpenSSH or PEM private key.",
        ));
    };
    if !has_matching_footer || !saw_body_line {
        return Err(AppError::new(
            ErrorCode::Validation,
            "The selected private key file is empty or incomplete.",
        ));
    }
    if header_encrypted || proc_type_encrypted {
        if !is_valid_strict_base64(&body) {
            return Err(AppError::new(
                ErrorCode::Validation,
                "The selected encrypted private key file has invalid PEM encoding.",
            ));
        }
        return Ok((format, true));
    }
    match decode_secret_key(material, None) {
        Ok(_) => Ok((format, false)),
        Err(russh::keys::Error::KeyIsEncrypted) => Ok((format, true)),
        Err(_) => Err(AppError::new(
            ErrorCode::Validation,
            "The selected file is not a supported OpenSSH or PEM private key.",
        )),
    }
}

fn is_valid_strict_base64(input: &str) -> bool {
    let bytes = input.as_bytes();
    if bytes.len() < 4 || !bytes.len().is_multiple_of(4) {
        return false;
    }
    let val = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let (chunks, _) = bytes.as_chunks::<4>();
    for (idx, chunk) in chunks.iter().enumerate() {
        let is_last = idx + 1 == chunks.len();
        let Some(a) = val(chunk[0]) else {
            return false;
        };
        let Some(b) = val(chunk[1]) else {
            return false;
        };
        let _ = (a, b);
        match (chunk[2], chunk[3]) {
            (b'=', b'=') if is_last => {
                if (b & 0x0f) != 0 {
                    return false;
                }
            }
            (c2, b'=') if is_last => {
                let Some(c) = val(c2) else {
                    return false;
                };
                if (c & 0x03) != 0 {
                    return false;
                }
            }
            (c2, c3) => {
                if val(c2).is_none() || val(c3).is_none() {
                    return false;
                }
            }
        }
    }
    true
}
/// Creates independent SSH sessions; only immutable configuration and host pins are shared.
pub struct SshProvider {
    known_hosts: Arc<KnownHosts>,
}

impl SshProvider {
    pub fn new(known_hosts: Arc<KnownHosts>) -> Self {
        Self { known_hosts }
    }

    /// Complete host verification before transmitting authentication material.
    /// Cancel the supplied token to close this session, including after connect returns.
    pub async fn connect(
        &self,
        host: &Host,
        credential: Credential,
        cancellation: CancellationToken,
    ) -> Result<Arc<SshSession>, AppError> {
        credential.validate(host.connection.authentication)?;
        let endpoint = canonical_endpoint(&host.connection.hostname, host.connection.port)?;
        let lifetime = cancellation.child_token();
        let guard = lifetime.clone().drop_guard();
        let closed = Arc::new(AtomicBool::new(false));
        let handler = Client {
            known_hosts: self.known_hosts.clone(),
            hostname: endpoint.clone(),
            port: host.connection.port,
            closed: closed.clone(),
        };
        let config = Arc::new(client::Config {
            // Bound unconsumed remote packets as well as the collected output.
            window_size: OUTPUT_LIMIT as u32,
            maximum_packet_size: 16 * 1024,
            channel_buffer_size: 4,
            keepalive_interval: Some(Duration::from_secs(20)),
            keepalive_max: 3,
            ..Default::default()
        });
        let mut handle = bounded(&lifetime, CONNECT_TIMEOUT, "connect", async {
            let addresses: Vec<_> = lookup_host((endpoint.as_str(), host.connection.port)).await
                .map_err(|error| {
                    tracing::warn!(stage = "dns", io_kind = ?error.kind(), "SSH address resolution failed");
                    AppError::new(ErrorCode::Dns, "The server hostname could not be resolved.")
                })?.collect();
            if addresses.is_empty() {
                return Err(AppError::new(ErrorCode::Dns, "The server hostname did not resolve to an address."));
            }
            let stream = TcpStream::connect(addresses.as_slice()).await.map_err(|error| io_error("connect", &error))?;
            stream.set_nodelay(true).map_err(|error| io_error("socket", &error))?;
            client::connect_stream(config, CancellableStream::new(stream, lifetime.clone()), handler).await.map_err(HandlerError::into_app)
        }).await?;

        bounded(&lifetime, AUTH_TIMEOUT, "authentication", async {
            let authenticated = match host.connection.authentication {
                AuthenticationMethod::Password => {
                    let password = credential.password.as_ref().ok_or_else(|| AppError::new(ErrorCode::Authentication, "No password is available for this host."))?;
                    handle.authenticate_password(host.connection.username.as_str(), password.as_str()).await
                }
                AuthenticationMethod::PrivateKey => {
                    let key = tokio::task::spawn_blocking(move || {
                        let private_key = credential.private_key.as_ref().ok_or_else(|| AppError::new(ErrorCode::Authentication, "No private key is available for this host."))?;
                        decode_secret_key(private_key.as_str(), credential.passphrase.as_ref().map(|value| value.as_str()))
                            .map_err(|_| AppError::new(ErrorCode::Authentication, "The private key could not be unlocked. Check its format and passphrase."))
                    }).await.map_err(|_| AppError::new(ErrorCode::Authentication, "The private key could not be loaded."))??;
                    let hash_algorithm = handle.best_supported_rsa_hash().await.map_err(|error| transport_error("authentication", &error))?.flatten();
                    handle.authenticate_publickey(host.connection.username.as_str(), PrivateKeyWithHashAlg::new(Arc::new(key), hash_algorithm)).await
                }
            }.map_err(|error| transport_error("authentication", &error))?;
            if !authenticated.success() {
                return Err(AppError::new(ErrorCode::Authentication, "SSH authentication was rejected. Check the username and credentials."));
            }
            Ok(())
        }).await?;
        tracing::info!(host_id = %host.id, stage = "authenticated", "SSH session established");
        Ok(Arc::new(SshSession {
            handle: Mutex::new(handle),
            lifetime,
            _guard: guard,
            closed,
        }))
    }
}

#[cfg(test)]
mod key_import_tests {
    use super::*;
    use russh::keys::{Algorithm, PrivateKey, ssh_key::LineEnding};

    #[test]
    fn inspects_unencrypted_and_encrypted_openssh_and_rejects_invalid_material() {
        let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let plain = key.to_openssh(LineEnding::LF).unwrap();
        assert_eq!(
            inspect_private_key(plain.as_str()).unwrap(),
            (PrivateKeyFormat::Openssh, false)
        );

        let encrypted = key
            .encrypt(&mut rand::rng(), "test-passphrase-123")
            .unwrap()
            .to_openssh(LineEnding::LF)
            .unwrap();
        assert_eq!(
            inspect_private_key(encrypted.as_str()).unwrap(),
            (PrivateKeyFormat::Openssh, true)
        );

        // Public key / garbage / NUL / oversized must fail closed.
        let public = key.public_key().to_openssh().unwrap();
        assert_eq!(
            inspect_private_key(&public).unwrap_err().code,
            ErrorCode::Validation
        );
        assert_eq!(
            inspect_private_key("not a key").unwrap_err().code,
            ErrorCode::Validation
        );
        assert_eq!(
            inspect_private_key("\0").unwrap_err().code,
            ErrorCode::Validation
        );
        assert_eq!(
            inspect_private_key(&"x".repeat(MAX_PRIVATE_KEY_BYTES + 1))
                .unwrap_err()
                .code,
            ErrorCode::Validation
        );

        // Encrypted PKCS#8 PEM header built programmatically to satisfy repo hygiene.
        let enc_pem = format!(
            "{}ENCRYPTED {}{}\nMIIFDjBABgkqhkiG9w0BBQ0w\n{}ENCRYPTED {}{}\n",
            "-----BEGIN ", "PRIVATE KEY", "-----", "-----END ", "PRIVATE KEY", "-----",
        );
        assert_eq!(
            inspect_private_key(&enc_pem).unwrap(),
            (PrivateKeyFormat::Pem, true)
        );

        // Missing END footer must fail closed.
        let no_footer = format!(
            "{}ENCRYPTED {}{}\nMIIFDjBABgkqhkiG9w0BBQ0w\n",
            "-----BEGIN ", "PRIVATE KEY", "-----",
        );
        assert_eq!(
            inspect_private_key(&no_footer).unwrap_err().code,
            ErrorCode::Validation
        );

        // Mismatched END footer label must fail closed.
        let mismatched_footer = format!(
            "{}ENCRYPTED {}{}\nMIIFDjBABgkqhkiG9w0BBQ0w\n{}RSA {}{}\n",
            "-----BEGIN ", "PRIVATE KEY", "-----", "-----END ", "PRIVATE KEY", "-----",
        );
        assert_eq!(
            inspect_private_key(&mismatched_footer).unwrap_err().code,
            ErrorCode::Validation
        );

        // Invalid Base64 body must fail closed.
        let bad_b64 = format!(
            "{}ENCRYPTED {}{}\nnot!base64\n{}ENCRYPTED {}{}\n",
            "-----BEGIN ", "PRIVATE KEY", "-----", "-----END ", "PRIVATE KEY", "-----",
        );
        assert_eq!(
            inspect_private_key(&bad_b64).unwrap_err().code,
            ErrorCode::Validation
        );
    }
}
