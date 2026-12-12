# Watermark Remover

A free, private, fully in-browser tool that removes watermarks and logos from images and videos.
No server, no sign-up, no uploads: everything runs on the visitor's device.

Created and Designed by Abhrajyoti Dutta

## Deploy on GitHub Pages
1. Create a new GitHub repository (e.g. `watermark-remover`).
2. Upload every file in this folder to the repository root (including `.nojekyll`).
3. Go to **Settings > Pages**, set **Source** to *Deploy from a branch*, choose `main` and `/ (root)`, and save.
4. After a minute your site is live at `https://<your-username>.github.io/watermark-remover/`.

## Files
- `index.html`, `style.css`, `app.js`: interface and logic
- `detect.js`: automatic watermark locator
- `inpaint.js`, `worker.js`: texture-aware fill engine (PatchMatch for images, fast fill with grain matching for video)
- `logo.svg`: site logo

## How it works
- **Auto**: the watermark is searched for in the four corners (press Auto-detect again to try the next candidate). For videos, several frames are compared because a logo stays put while the picture behind it changes.
- **Manual**: drag a box over the watermark, or use the corner quick-select buttons.
- **Images**: the fill adapts to the surroundings. Smooth or gradient areas are rebuilt from the colours around the watermark with matching grain; textured areas are rebuilt from real patches of the same picture, kept to the local colour so no foreign colours get mixed in.
- **Videos**: processed in real time while playing, then re-encoded in the browser. Audio is kept. The site benchmarks your device first and uses the sharper texture-aware fill when it can keep up, otherwise the faster smooth fill.

## Notes
- This is classical inpainting, not a neural network. Results are best on small logos over detailed or smooth backgrounds; very large or complex areas can show traces.
- Use only on content you own or have permission to edit, and follow the platform's rules on labelling AI-generated content.
- Open the site through GitHub Pages or a local server (`python3 -m http.server`), not by double-clicking the file, so the background worker can load.
