# Privacy Policy — Mini Sites for Confluence

**Vendor:** P&D VISION
**App:** Mini Sites for Confluence (app key `com.zenuml.confluence.minisite`)
**Contact:** support@zenuml.com

This policy explains what data Mini Sites for Confluence processes, where it is stored, and how it can
be deleted. It applies to all versions of the app listed on the Atlassian Marketplace.

## What the app does

Mini Sites for Confluence lets an editor upload a multi-file static bundle (HTML/CSS/JS and assets) and
embeds it, live, inline on a Confluence page. Unlike a "Runs on Atlassian" app, the bundle is not stored
inside Atlassian's infrastructure — it is provisioned to an external processor (Cloudflare) and served
from there back into the page.

## What data leaves Atlassian, and where it goes

- **Uploaded bundles.** When an editor publishes a mini-site, the multi-file bundle they upload is sent
  to a Cloudflare Worker and stored as a per-page, per-instance Worker (Cloudflare Workers for
  Platforms). The bytes are served back into the page from Cloudflare, not from Atlassian.
- **No Atlassian user PII is intentionally collected.** The app does not store account IDs, names,
  emails, or Confluence content other than the bundle the editor chooses to upload. The one exception is
  usage events recorded by earlier versions, described under "Usage statistics" below. If an editor puts
  personal data *inside* a bundle, that data is stored on Cloudflare as part of the bundle — the editor
  controls what a bundle contains.
- **Usage statistics.** The app sends usage events to Mixpanel, Inc. so that we can count active sites and
  find failures. An event contains your Confluence site's cloud ID, the action (for example: macro opened,
  publish succeeded, publish failed), a fixed reason code, and figures such as file count, total size and
  duration. It does not contain account IDs, names, email addresses, page titles, page content, file names
  or file contents. The cloud ID identifies your site, not a person. Events recorded by earlier versions of
  the app also contained the Atlassian account ID of the person using it.
- **Sub-processors:**
  - Cloudflare, Inc. (Workers for Platforms) hosts and serves the bundles. Region: Cloudflare's global edge
    network.
  - Mixpanel, Inc. stores the usage statistics. Region: United States.

## Why this app declares "Stores personal data? = Yes"

The app caches uploaded bundle content on Cloudflare for longer than 24 hours (it must persist to keep
the embed live), which is the threshold Atlassian uses for the personal-data declaration — so the
declaration is **Yes** even though no Atlassian-account PII is deliberately collected by the app itself.

## Retention & deletion (DSAR / GDPR erasure)

- A published bundle stays on Cloudflare until a new publish from the same macro replaces it, or until we
  delete it on request.
- **There is no automatic deletion.** Removing the macro, deleting the page, or uninstalling the app does not
  delete the bundle.
- **Deletion on request:** a data subject or an admin can ask us to erase a specific bundle. We delete that
  instance through the control Worker, which removes the bundle from Cloudflare.
- **Contact for privacy or erasure requests:** support@zenuml.com.

## Access controls

Bundles have no permanent public address. They are served only via the dispatch Worker, through an
HMAC-signed address that the app creates when someone opens the page. Each address works for one mini-site
and expires after 5 minutes. Confluence page permissions are inherited via Forge, so the app creates an
address only for people who can view the page. The address is not tied to a person: anyone who receives it
can open the mini-site until it expires.

## Changes to this policy

Material changes to this policy will be reflected in this document's git history in the app's public
repository, [ZenUml/conf-mini-sites](https://github.com/ZenUml/conf-mini-sites).
