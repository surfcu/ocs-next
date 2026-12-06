# Nextcloud App Store Publishing Runbook (`opencadstudio`)

End-to-end procedure for registering `opencadstudio` on [apps.nextcloud.com](https://apps.nextcloud.com/) and publishing signed releases (`0.2.0-beta.1` and future versions).

---

## Prerequisites
- Local tools: `openssl`, `docker` (with `nextcloud:35-apache` or a host `occ` path via `OCS_OCC_PATH`), `gh` CLI (or GitHub web UI), and `git`.
- A public email address visible on your GitHub profile (required by Nextcloud maintainers when reviewing certificate requests).
- Built WASM and JS assets up to date in `public/wasm/` and `js/` (`make build`), and `appinfo/info.xml`, `package.json`, and `CHANGELOG.md` aligned on the target release version (pre-releases such as `0.2.0-beta.1` are automatically flagged as **Beta** on `apps.nextcloud.com`, with release notes imported from `## [Unreleased]` in `CHANGELOG.md`).

---

## 1. Generate the App Private Key & CSR (One-Time)

Create `~/.nextcloud/certificates/` and generate a 4096-bit RSA key and CSR whose Common Name (`CN`) matches `<id>` in [info.xml](file:///home/surfcu/ocs-next/appinfo/info.xml) (`opencadstudio`):

```bash
mkdir -p ~/.nextcloud/certificates
cd ~/.nextcloud/certificates
openssl req -nodes -newkey rsa:4096 \
  -keyout opencadstudio.key \
  -out opencadstudio.csr \
  -subj "/CN=opencadstudio"
chmod 600 ~/.nextcloud/certificates/opencadstudio.key
```

> **Security:** Keep `~/.nextcloud/certificates/opencadstudio.key` private and backed up offline. Never commit it to Git or share it.

---

## 2. Request the Signed App Certificate (`nextcloud/app-certificate-requests`)

1. Fork [nextcloud/app-certificate-requests](https://github.com/nextcloud/app-certificate-requests) on GitHub and clone your fork (or use the GitHub web UI).
2. Add your CSR at the exact path `opencadstudio/opencadstudio.csr` with the contents of `~/.nextcloud/certificates/opencadstudio.csr`.
3. Commit the file **with your own human DCO sign-off** (`Signed-off-by: Real Name <email>` matching your commit author — per Nextcloud's policy, only a human may add the DCO sign-off, never an AI tool or bot):
   ```bash
   git add opencadstudio/opencadstudio.csr
   git commit -s -m "Add certificate request for opencadstudio"
   git push origin HEAD
   ```
4. Open a Pull Request to `nextcloud/app-certificate-requests`:
   - Keep the full PR template intact and tick the applicable checkboxes.
   - Include the public repository link: `https://github.com/surfcu/ocs-next`.
   - Wait for all automated checks (including DCO) to pass; do not ping reviewers.
5. Once merged, copy the signed certificate `opencadstudio/opencadstudio.crt` returned by Nextcloud maintainers into `~/.nextcloud/certificates/opencadstudio.crt` (trimming any extra leading/trailing blank lines).

---

## 3. Register `opencadstudio` on `apps.nextcloud.com` (One-Time)

1. Sign in to [apps.nextcloud.com](https://apps.nextcloud.com/) and open **Developer → Register App** (`https://apps.nextcloud.com/developer/apps/new`).
2. Compute the app-ID ownership signature:
   ```bash
   echo -n "opencadstudio" \
     | openssl dgst -sha512 -sign ~/.nextcloud/certificates/opencadstudio.key \
     | openssl base64
   ```
3. Paste:
   - **Certificate:** full contents of `~/.nextcloud/certificates/opencadstudio.crt`
   - **Signature:** base64 output from the command above
4. Submit to claim ownership of `opencadstudio`.

---

## 4. Build & Verify the Signed Release Archive

1. Validate `appinfo/info.xml` against the live Nextcloud App Store schema:
   ```bash
   curl -fsSL https://apps.nextcloud.com/schema/apps/info.xsd -o /tmp/nc-info.xsd
   OCS_INFO_XSD=/tmp/nc-info.xsd ./scripts/verify-phase2.sh
   ```
2. Build the signed deterministic slim release archive:
   ```bash
   make dist-signed
   ```
   *(Equivalent to `./scripts/package-release.sh --sign`, using `~/.nextcloud/certificates/opencadstudio.{key,crt}` by default; override with `--key=...`, `--cert=...`, or `OCS_OCC_PATH=/path/to/occ`.)*

   This produces and self-verifies:
   - `dist/opencadstudio-0.2.0-beta.1.tar.gz` — deterministic allowlisted archive containing `opencadstudio/appinfo/signature.json` (Nextcloud `phpseclib3` RSA-PSS `sha1`/`sha512` `saltLength=0` integrity signature covering every shipped file), `CHANGELOG.md`, `LICENSE`, `THIRD_PARTY_NOTICES.md`, `public/wasm/LICENSE`, `latin.ttf` + `greek.ttf`, and `font-catalog.json`.
   - `dist/opencadstudio-0.2.0-beta.1.tar.gz.sha256` — SHA-256 checksum.
   - `dist/opencadstudio-0.2.0-beta.1.tar.gz.sig` — base64 SHA-512 detached signature over the `.tar.gz` archive verified against `opencadstudio.crt`.

---

## 5. Publish the GitHub Release & Submit to `apps.nextcloud.com`

1. Tag and publish the GitHub Release hosting the signed `.tar.gz` asset:
   ```bash
   git tag -a v0.2.0-beta.1 -m "Release v0.2.0-beta.1"
   git push origin v0.2.0-beta.1
   gh release create v0.2.0-beta.1 \
     dist/opencadstudio-0.2.0-beta.1.tar.gz \
     dist/opencadstudio-0.2.0-beta.1.tar.gz.sha256 \
     --prerelease \
     --title "v0.2.0-beta.1" \
     --notes-file CHANGELOG.md
   ```
2. Open **Developer → Upload App Release** (`https://apps.nextcloud.com/developer/apps/releases/new`) and submit:
   - **Download URL:** `https://github.com/surfcu/ocs-next/releases/download/v0.2.0-beta.1/opencadstudio-0.2.0-beta.1.tar.gz`
   - **Signature:** full contents of `dist/opencadstudio-0.2.0-beta.1.tar.gz.sig`
   - **Nightly:** leave unchecked for tagged pre-releases (`0.2.0-beta.1` is automatically marked as Beta by Nextcloud App Store's semver pre-release detection).
3. Verify the published listing at `https://apps.nextcloud.com/apps/opencadstudio` and test a clean 1-click install on a fresh Nextcloud 31–35 instance via `occ app:install opencadstudio`.

---

## Optional Enhancements & Maintenance
- **Screenshots:** Once screenshots are committed (e.g., under `docs/screenshots/`), add `<screenshot>https://raw.githubusercontent.com/surfcu/ocs-next/main/docs/screenshots/...</screenshot>` right after `<repository>` and before `<dependencies>` in `appinfo/info.xml`.
- **Certificate Renewal / Key Rotation:** Before `opencadstudio.crt` expires (or if `opencadstudio.key` is lost), submit a new CSR PR to `nextcloud/app-certificate-requests`, re-register the new certificate on `apps.nextcloud.com`, and re-upload signed releases.
