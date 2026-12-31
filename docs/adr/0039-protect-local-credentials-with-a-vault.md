# Protect local credentials with a per-profile vault

Accepted. This revises the plaintext storage decision in [ADR-0020](0020-a-management-page-apart-from-the-daemon.md) and the startup flow in [ADR-0036](0036-desktop-distribution-and-managed-runtime.md). The [Life Snapshot boundary](0034-digital-life-operating-system-architecture.md) stays in effect.

## Context

An operator may copy a profile for support or move a portable installation. Filesystem permissions alone cannot protect credentials inside that copy. The management process must work without the daemon, and both processes can write credentials. A ChatGPT refresh can replace a token while ordinary keys and a DeepSeek grant have their own revision and writer lock.

## Decision

Keep the existing file paths, separate locks and logical JSON schemas. Encrypt each complete document with a fresh 96-bit nonce and AES-256-GCM with a 128-bit tag. The authenticated context includes the vault identity, primary filename, format, provider and document role. The revision for ordinary credentials covers published ciphertext. Plaintext is available to the existing readers and in-process redaction filters after unlocking. The environment override order, disabled entries, App permissions and masked management responses stay unchanged.

A directory contains one vault. Its `credentials.vault.json` identifies the provider and the primary filename. Each vault gets a random 32-byte data key. Windows protects it with current-user DPAPI. macOS Keychain and Linux Secret Service hold one entry per vault. For servers, a separate operator-supplied key file wraps the data key. Portable installations use a password-derived wrapping key. Version 1 fixes scrypt at N=131072, r=8, p=1 with a random 16-byte salt. An independent password export uses a new salt and a distinct authenticated purpose.

Installed desktop builds provision system protection on first use. Portable builds ask for a password. Existing secrets require explicit migration. If system storage is unavailable, the operator can choose password protection when creating a vault. An existing vault always requires its original provider. The desktop shell signs in as before, and the management process gates normal operations and auto-start on unlocking. A managed password-backed daemon gets the data key once through its private parent-child IPC channel. The password stays in the management process after submission only for key derivation. Standalone deployments can continue to use legacy files or explicitly enable encryption.

Migration and import validate both source documents, serialize with both writers and verify ciphertext before replacing any original. The descriptor temporarily contains an authenticated encrypted recovery record. A retry can finish the same publication if each file matches the original bytes or the prepared replacement. A conflicting edit stops recovery. An active descriptor rejects plaintext. Import requires an empty vault and an offline daemon.

## Consequences

Older clients cannot read encrypted files. Life Snapshots omit encrypted credentials, the descriptor and credential archives. A separate password-protected export allows migration to another provider or machine. A directory copy alone cannot restore system-bound access. Operators must keep recovery material separately. A valid old copy of all vault files can still be replayed. Encryption protects stored files and cannot isolate secrets from trusted code in an unlocked process or remove plaintext from earlier backups.
