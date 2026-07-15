# At Thirty: Public Portfolio Edition

This folder is the privacy-safe public copy of the 30th birthday monograph. It
preserves the original interactive frontend and shared backend while replacing
all baked-in names, messages, personal details, and photographs.

## Included

- Nine generated, person-free gallery placeholders
- Three placeholder letters
- Editable About content and placeholder portrait upload
- Shared add, edit, and remove workflows for letters and gallery images
- A Netlify Function backed by Netlify Blobs
- Browser-local fallback when the API is unavailable
- Visitor-controlled letter-lock and gallery-blur demonstrations

The lock and blur switches affect only the current browser. Letters, uploads, and
About edits are shared with every visitor when the site is running on Netlify.

## Privacy and demo safety

The baked-in site contains no private source material. Editing forms warn that
submissions are public and should contain only fictional, placeholder, or
non-sensitive content. Uploaded images are downscaled and re-encoded as JPEG.

The public deployment uses its own Blob store named `at-thirty-public-demo`. It
does not read from or write to the original birthday site's store.

This open demo has no account system. Anyone with access can add, edit, or remove
demo submissions. Server limits cap the collection at 120 added letters and 60
added images. Add authentication or a scheduled reset before promoting it to a
high-traffic audience.

## Preview

Install the Blob dependency, then start the full Netlify preview:

```bash
npm install
npm run dev
```

A frontend-only preview still works with `python3 -m http.server 4173`. When the
API is unavailable, edits stay in that browser and newly added items can sync on
a later successful full-stack visit.

## Deploy on Netlify

From this folder:

```bash
npx netlify-cli login
npx netlify-cli init
npx netlify-cli deploy --prod
```

No environment variables are required. Netlify reads `netlify.toml`, publishes
the folder root, and bundles `netlify/functions/api.mjs`.
