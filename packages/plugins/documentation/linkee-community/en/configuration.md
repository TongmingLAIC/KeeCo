# Configuration and API

The default catalog is `https://linkee.ac.cn` with `https://linkee.tlaic.ac.cn` as its alternate. Authorization starts automatically on an available operations site, either `https://ops.linkee.ac.cn` or `https://ops.linkee.tlaic.ac.cn`. Refresh, revocation and submissions use the original issuer. Self-hosted deployments can configure `pluginCommunity.origin`, `publicOrigin` and `publishOrigin`.

| Method | KeeCo path                               | Purpose                                                                                  |
| ------ | ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| GET    | `/api/v1/linkee-community`               | Read the account, effective publishing permissions and expiry, or check pending consent  |
| POST   | `/api/v1/linkee-community/authorize`     | Start authorization for the signed-in user and return the consent URL and request expiry |
| POST   | `/api/v1/linkee-community/rotate`        | Refresh short-lived credentials                                                          |
| POST   | `/api/v1/linkee-community/disconnect`    | Revoke access                                                                            |
| GET    | `/api/v1/plugins/markets/community`      | Browse the three markets by category or search term                                      |
| POST   | `/api/v1/linkee-community/contributions` | Submit new plugins, agents or versions                                                   |
| POST   | `/api/v1/skills/hub/contributions`       | Preview an owned skill and confirm with the publisher ID from the preview                |

The host encrypts credentials and polling secrets. The browser receives the consent URL. Operators must configure the trusted KeeCo Ed25519 signing identity. Personal desktops use a verified user-to-key mapping. Managed hosts may point `pluginCommunity.identityKeyFile` to a private PKCS#8 key readable by the host and register the matching managed-host public key with the operations service.

For local acceptance start the community repository's `--keeco-preview` fixture and run `node scripts/acceptance/linkee-community-sites.mjs <fixture info file> [admin build directory]`. Passing a built admin bundle also exercises browser sign-in and consent.
