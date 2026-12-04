# 0041. TLS and hashes follow CNSA 2.0 wherever Spyria chooses them

## Context

NSA's advisory [Immediate Actions to Push Toward Post-Quantum](https://media.defense.gov/2026/Dec/01/2004039413/-1/-1/0/CSA_Immediate_Actions_Push_Toward_PQC.PDF) (PP-26-4956, December 2026) asks to move TLS to 1.3 with approved profiles and to use the CNSA 2.0 algorithms: ML-KEM-1024 for key establishment, ML-DSA-87 for signatures, AES-256, and SHA-384 or SHA-512. Where a post-quantum option is not available, the classical fallback is P-384. X25519 and P-256 are not approved.

Browsers offer X25519MLKEM768 as their post-quantum key exchange, not ML-KEM-1024. A server that offers only CNSA 2.0 groups gives browsers a classical P-384 exchange until they ship ML-KEM-1024.

## Decision

- **Public HTTPS accepts TLS 1.3 only where Spyria sets it.**
  - AWS uses the CNSA 2.0 listener policy `ELBSecurityPolicy-TLS13-1-3-CNSA2-INTEROP1-FIPS-PQ-2026-07`: AES-256, ML-KEM-1024, with P-384 as the only classical fallback, and the ACM certificate is P-384.
  - Google Cloud uses an SSL policy with the `RESTRICTED` profile and a TLS 1.3 minimum.
  - Caddy, on a self-hosted install, offers P-384 only and gets P-384 certificates.
- **Managed Postgres accepts TLS 1.3 connections only.**
- **Hashes and MACs are SHA-512.** This covers session tokens (HS512), the key the secret box encrypts with (HKDF-SHA-512 to AES-256-GCM), key ids, derived keys, stored token hashes, signed state and the sign-in cookies (login and account), which Spyria signs itself rather than with its web framework's HMAC-SHA-256 cookies.
- The strict profile is kept even where browsers lose post-quantum key exchange, rather than offering X25519MLKEM768.

## Consequences

- Clients limited to TLS 1.2 can no longer connect.
- Browsers reach the AWS load balancer and Caddy over classical P-384 until they offer ML-KEM-1024. Caddy offers ML-KEM-1024 once a release can name it ([caddy#8496](https://github.com/caddyserver/caddy/issues/8496)).
- What Spyria does not choose stays as the platform sets it. Each guide records it as a limit:
  - Azure Container Apps ingress keeps a TLS 1.2 minimum.
  - Google- and Azure-managed certificates use the key type their platform picks.
  - Google's load balancer picks its TLS 1.3 cipher suites and groups, and Caddy its cipher suites, AES-128 included.
  - Behind a Cloudflare Tunnel, the edge's TLS is set in Cloudflare.
  - GitHub requires HMAC-SHA256 webhooks and RS256 App tokens.
  - The gateway hashes virtual keys with SHA-256.
- Changing the hashes and the secret box key invalidates what was stored under the old ones:
  - sessions sign in again;
  - runtime hosts pair again;
  - running and warm runtimes are made again, since their keys came from the previous derivation;
  - stored secrets (SSO client secrets, the GitHub App and members' GitHub tokens) are entered again.
  
  There is no deployment to carry over yet, so no code keeps the old forms.
