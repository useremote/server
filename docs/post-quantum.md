# Post-quantum protection

What in Remote Server holds against a quantum computer, what doesn't, and what to do about it. Assessment dated 15 December 2026. Source baseline: `797041c`, when both apps were in one repository, and engine `934189ed`. Remote Connect's side is in [its own page](https://github.com/useremote/connect/blob/main/docs/post-quantum.md). This is a design assessment. Production TLS settings, repository secrets, deployed binaries and actual user credentials were unavailable.

**Prioritize hybrid TLS on every network hop carrying sessions or remote desktop traffic. Start dual signing releases while the existing update key is still trustworthy.** Retain the current random bearer secrets and password and TOTP formats. Remote cannot claim quantum resistance across this system.

## What each change protects

- **Recorded traffic.** An adversary can retain today's classical ECDHE handshakes and encrypted traffic, then use a sufficiently capable future quantum computer to recover session keys. Forward secrecy against later theft of a certificate key does not prevent this. Screen contents, files, clipboard data, terminal output, passwords and long-lived device tokens can remain valuable after a session expires.
- **Future impersonation.** The same capability could recover signing keys from RSA, ECDSA or Ed25519 public keys and forge certificates, passkey assertions or releases. A forged signature alone does not decrypt an old forward-secret session. A hybrid key exchange alone does not prevent future active impersonation.
- **Symmetric secrets.** Shor's algorithm does not target SHA-256 preimages, HMAC or scrypt. Idealized quantum search takes roughly 2^128 queries for a uniform 256-bit secret. That estimate does not extend to human passwords or imply that an attacker can query a rate-limited online service in superposition. [NIST recommendations](https://csrc.nist.gov/projects/post-quantum-cryptography/faqs)

[NIST FIPS 203](https://csrc.nist.gov/pubs/fips/203/final) specifies ML-KEM for establishing secrets. [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) specifies ML-DSA for signatures. [RFC 10024](https://datatracker.ietf.org/doc/rfc10024/) combines X25519 with ML-KEM-768 in TLS 1.3 as `X25519MLKEM768` (group 4588, `0x11ec`). Use the final group, avoiding obsolete Kyber draft identifiers. Using a standardized algorithm does not establish FIPS module validation.

## Network boundaries

### Browser to dashboard or edge

The browser negotiates HTTPS and WSS. The TLS terminator determines the available groups and certificate chain. No repository setting establishes which group a deployment uses. In `dashboard/server/devices.ts` and `terminal.ts`, the browser upgrades connections at `/api/stream/:id` and `/api/terminal/:id`. The dashboard relays data over a separate host socket. Each TLS connection protects only its own hop. The edge, any terminating proxy and the dashboard can read traffic.

Enable TLS 1.3 with hybrid preference on the public listener. Retain classical fallback initially for older clients and corporate inspection proxies. Preserve HTTP/1.1 Upgrade, same-origin checks and long-lived WebSocket timeouts. Browser JavaScript cannot select the TLS group. [Cloudflare's compatibility table](https://developers.cloudflare.com/ssl/post-quantum-cryptography/pqc-support/) lists Chrome and Edge 131+, Firefox desktop 132+ and Safari 26+ with hybrid exchange by default. Test managed browsers and mobile OS versions separately. Public certificate authentication remains dependent on browser and CA support for new signature schemes.

For a single hybrid share the client sends 1,216 bytes and the server 1,120, compared with 32 each for X25519. The difference is 2,272 bytes before framing and additional shares. Expect extra handshake CPU and possible packet fragmentation or an extra round trip for a retry. There is no ML-KEM cost per video frame or terminal message. Measure connection failures and reconnect latency as well as throughput.

### Cloudflare to origin

[Cloudflare's edge](https://developers.cloudflare.com/ssl/post-quantum-cryptography/) supports hybrid key agreement for capable clients. A browser test of the edge says nothing about the origin. Choose the relevant deployment path.

- **Proxied HTTPS origin.** Use Full (strict) with a valid origin certificate and a TLS 1.3 proxy supporting the hybrid group. [Automatic selection](https://developers.cloudflare.com/ssl/post-quantum-cryptography/pqc-to-origin/) can choose a classical first share across a zone. Inspect the zone's [origin setting](https://developers.cloudflare.com/api/origin-post-quantum-encryption/methods/get/). Where manual selection applies, `supported` can require a retry and `preferred` sends a hybrid share first. Neither guarantees negotiation. Check origin logs per hostname. For an isolated origin requiring hybrid, allow only TLS 1.3 and hybrid groups after testing all callers, health checks and failover.
- **Cloudflare Tunnel.** [cloudflared 2026.5.0+](https://developers.cloudflare.com/tunnel/reference/run-parameters/#post-quantum) supports hybrid exchange over QUIC and HTTP/2 with classical fallback by default. Test `--post-quantum` to fail closed. Place the connector beside the dashboard or protect the connector-to-service hop independently.
- **Origin authentication, later pilot.** Cloudflare supports ML-DSA client certificates for custom Authenticated Origin Pulls and ML-DSA trust anchors in a Custom Origin Trust Store. These require compatible plan features, private PKI, TLS software and certificate rotation. Larger certificates and signatures add kilobytes. Replacing zone trust roots can break other origins. Test in isolation and restrict accepted credentials on the verifying side before claiming protection against forgery. This does not upgrade visitor authentication. [Origin requirements](https://developers.cloudflare.com/ssl/post-quantum-cryptography/pqc-to-origin/)

### Dashboard server and outbound HTTPS

`dashboard/server/app.ts` uses `node:http.createServer`. The default listener is `127.0.0.1`. `REMOTE_ORIGIN` controls the public origin, not encryption. Keep plaintext on trusted loopback. A remote proxy forwarding HTTP across a network exposes the entire stream today. Put a TLS proxy beside Node or use a protected tunnel for that leg.

The local Node 26.14.0 build reported OpenSSL 3.5.9 and `tls.DEFAULT_ECDH_CURVE === "auto"`. [OpenSSL 3.5](https://docs.openssl.org/3.5/man3/SSL_CONF_cmd/) puts the hybrid group first by default. Node's outbound `fetch` calls in `update.ts` can benefit when the peer and runtime policy permit. Check actual negotiation on each endpoint. If direct HTTPS becomes necessary later, use `node:https.createServer` with managed keys, certificates and [Node TLS options](https://nodejs.org/api/tls.html), retaining the upgrade handlers. Prefer the default group list. The local runtime accepted `ecdhCurve: "X25519MLKEM768:X25519:P-256"` in `tls.createSecureContext`. This only checks configuration parsing. Explicit lists can change the initial shares and fallback behavior.

## Credentials and identity

### Pairing and device access

A pairing code carries a 128-bit random secret, works once for 10 minutes and never crosses the wire (`dashboard/server/pairing.ts`). The device credential it yields has 256 random bits, and the server keeps only its SHA-256 digest. Neither needs replacing. Recorded classical TLS could eventually expose a credential that is still valid, so protect both sockets, revoke lost devices and consider pairing long-lived computers again after moving to hybrid TLS. See [pairing](security.md#pairing-and-device-credentials).

### Browser sessions and terminal grants

`store.ts` creates 32-byte random session tokens and stores SHA-256 digests. `config.ts` and `http.ts` set `__Host-remote_session` with Secure, HttpOnly, Path=/, SameSite=Strict and a default 24-hour lifetime. `pending.ts` uses 24 random bytes for the ceremony handle. Terminal opening uses a 16-byte single-use ticket bound to session, device and host socket for ten seconds (`packages/shared/terminal.ts`).

These are opaque capabilities. No JWT signing algorithm needs replacing. Expiry limits future replay but cannot erase recorded session contents. Preserve re-verification, revocation, origin checks and limits. Hybrid transport adds no cookie or ticket bytes.

### Passwords and TOTP

- `password.ts` uses NFKC, a random 16-byte salt and [scrypt](https://www.rfc-editor.org/rfc/rfc7914) with N=32768, r=8, p=1 and a 32-byte result. Memory is approximately 32 MiB per derivation. Offline guessing of weak passwords and disclosure in captured login traffic dominate. Retain scrypt and throttling. Benchmark higher work factors against memory and concurrent login limits before rehashing at login. Doubling N roughly doubles memory and work. ML-KEM and ML-DSA do not harden passwords.
- `totp.ts` uses a random 160-bit seed, HMAC-SHA-1, six digits and 30-second steps with adjacent-step tolerance and replay tracking. SHA-1 collision attacks do not directly recover an HMAC key. Short codes require online limits. Exposure of a provisioning QR code or stored seed permits future code generation. [RFC 6238](https://www.rfc-editor.org/rfc/rfc6238) allows SHA-256 and SHA-512. A new SHA-256 profile with a 32-byte seed is optional later, subject to authenticator testing and re-enrollment. It adds little CPU but cannot increase six-digit online guessing resistance.
- `store.ts` keeps the TOTP seed readable in the account JSON. Restrict file and backup access now. Plan secret-manager or OS-backed encryption with separate key custody and tested recovery. A captured backup is an immediate risk independent of quantum computing.

### Passkeys and security keys

`auth.ts` delegates registration and assertion verification to SimpleWebAuthn 14.2.0, requires user verification and stores the COSE public key. A local call to `generateRegistrationOptions()` with the installed server library on Node 26 returned **ML-DSA-44 (-48), ES384 (-35), EdDSA (-8), ES256 (-7), RS256 (-257)** in that order. Remote leaves the default list intact. [SimpleWebAuthn runtime behavior](https://simplewebauthn.dev/docs/14.1.x/advanced/server/pqc-ml-dsa-support) and the [IANA COSE registry](https://www.iana.org/assignments/cose) explain this result.

An offer is insufficient evidence of a registered ML-DSA credential. [Chrome's WebAuthn guidance](https://developer.chrome.com/docs/modern-web-guidance/guides/security/passkey-registration) covers ML-DSA negotiation and missing browser SPKI conversions. Actual creation and use depend on browser, OS, authenticator or sync provider, and server verification. There is no basis for assuming either universal support or universal absence. A WebAuthn “hybrid” transport means cross-device authentication and says nothing about the signature.

Classical credentials face future assertion forgery given their public keys. ML-DSA-44 adds a 1,312-byte public key and 2,420-byte signature before wrapping, versus roughly 64 bytes each for P-256 coordinates and a raw signature. Test registration, login, re-verification, recovery and the 64 KiB body cap. Record only aggregate selected algorithm IDs from verified COSE keys. Keep classical compatibility until devices can enroll replacements. Existing credentials cannot be upgraded in place.

## Release integrity

### Manifest signing and update verification (implemented)

The protected release workflow produces Ed25519 and pure ML-DSA-65 signatures over the same UTF-8 prefix `remote-release-manifest-v1\n` followed by the exact JSON bytes, including the final newline. The ML-DSA context is empty. Both are in the signed record in the release's notes. See [releases](releases.md#the-signed-record) for the format, setup, rotation and recovery.

The dashboard reads public keys at runtime. The desktop embeds them at build time. With both pins, clients require **Ed25519 AND ML-DSA-65** before parsing the manifest. Release metadata cannot relax this policy. Forging Ed25519 alone cannot authorize replacement SHA-256 hashes for the installer. The desktop also verifies the downloaded installer against the signed hash before execution.

Older or Ed25519-only clients lack post-quantum protection. Distribute the first dual-key client while the existing trust anchor remains reliable. Dual signatures do not protect a compromised build or signing job, establish a Windows publisher identity, encrypt traffic or authenticate the initial download independently. Production keys and published release coverage remain unverified.

- **Node.** [Node crypto](https://nodejs.org/api/crypto.html) supports pure `ml-dsa-65`. A local disposable-key test successfully round-tripped a 1,952-byte raw public key and verified a 3,309-byte signature (4,412 base64 characters). Ed25519 uses 32 and 64 bytes respectively. A record is limited to 64 KiB. Its download and verification occur per candidate, outside the streaming path.
- **Rust.** [aws-lc-rs 1.20.0](https://crates.io/crates/aws-lc-rs/1.20.0) with default features exposes [stable ML_DSA_65](https://docs.rs/aws-lc-rs/1.20.0/src/aws_lc_rs/signature.rs.html) via `signature`. No `unstable` or `fips` flag is needed. Use raw key bytes with [UnparsedPublicKey](https://docs.rs/aws-lc-rs/1.20.0/aws_lc_rs/signature/index.html). Reusing the TLS library avoids a second native cryptographic dependency.
- **Assurance.** AWS maintains [releases](https://github.com/aws/aws-lc-rs/releases) and a [security reporting process](https://aws.github.io/aws-lc-rs/). I found no independent audit covering this exact wrapper version, ML-DSA verification path and Windows build. Treat that scope as unverified. Review the resolved [aws-lc-sys advisories](https://rustsec.org/packages/aws-lc-sys.html), pin the lockfile, run cross-language and negative tests, and review key custody before enforcement. The local interoperability harness uses disposable keys. Production signing remains unverified.

### GitHub and Windows

The public-repository build uses GitHub's [Sigstore-based attestations](https://docs.github.com/en/actions/concepts/security/artifact-attestations) for the installer and manifest. The workflow does not select the service signing algorithm. Inspect published bundles before attributing a specific algorithm. GitHub identity, runner integrity, HTTPS, tag controls and classical provenance signatures remain separate dependencies. Preserve pinned actions, environment review and provenance checks. Provider-wide post-quantum signing is externally controlled. Two keys accessible to the same compromised job can both be misused. Separate signing authority where practical.

No Authenticode signing step was evident in the reviewed workflow or Tauri configuration. A signed manifest does not give Windows a verified publisher. If a trusted code-signing identity is available, sign embedded executables before packaging and the installer before hashing or attesting. Use [SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool) with SHA-256 file and timestamp digests, an RFC 3161 timestamp and `verify /pa`. This adds certificate data and timestamp service latency. Classical publisher and timestamp keys still face future forgery. Defer ML-DSA Authenticode until the CA, signer, timestamp service and Windows trust policy interoperate across supported systems.

## Prioritized implementation plan

1. **Prove transport coverage first.** Update `docs/configuration.md` and `docs/security.md` with the proxy and Tunnel options above. Configure the actual TLS terminators outside the repository. From an authorized test client use OpenSSL 3.5 `s_client -connect HOST:443 -servername HOST -tls1_3 -groups X25519MLKEM768 -verify_hostname HOST -verify_return_error` with the correct trust roots. Repeat with normal defaults. A forced success proves capability only. Record the negotiated group on actual browser and host connections and at the origin, including a fresh WebSocket upgrade. Exercise enrollment, reconnect, streaming and terminal access. Track fallback rates and handshake latency without logging credentials.

2. **Done: Remote Connect uses AWS-LC.** Its connections offer the hybrid group first. See [its page](https://github.com/useremote/connect/blob/main/docs/post-quantum.md).

3. **Implemented dual signing.** The signing step checks both configured pins, verifies both outputs and preserves the original manifest bytes. Enable the protected environment. Both signatures are in one record.

4. **Implemented dual verification.** The Node dashboard and Rust desktop enforce both signatures when configured. The shared fixture harness covers legacy clients, stripped and malformed signatures, wrong keys, altered bytes, engine pins and installer tampering. Verify rollout separately in each deployment.

5. **Add identity regression coverage without forcing migration.** In `dashboard/server/auth.test.ts` and `reverify.test.ts`, check the runtime-dependent algorithm offer, verified ML-DSA-44 and classical fixtures, invalid assertions and recovery. Exercise real browser and authenticator combinations before changing `auth.ts` policy. Document account file and backup protection and verify issuer endpoint TLS independently. Leave the engine protocol, password hashes, TOTP enrollment and bearer formats unchanged.
