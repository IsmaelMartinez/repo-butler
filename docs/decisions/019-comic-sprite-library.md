# ADR-019: The Comic Is Painted From a Local Sprite Library

Date: 2026-12-13

Status: Accepted (shipped in #537; the earlier renderers are #536 and before)

## Context

The briefing comic went through three renderers in a fortnight: ASCII, block
pixels, then anti-aliased shapes drawn by code (`hooks/illustrate.js`, #536).
Each fixed alignment and none fixed the look. Figures built from circles and
lines read as diagrams however much acting the script gave them. Asking the
language model to draw (freehand ASCII, or SVG) was worse: that is where the
alignment went in the first place.

A comic needs drawn characters that stay the same person from panel to panel.
A hooks module cannot make them at run time: it has no Node, no zlib, no
network of its own, and a strip must draw in well under a second.

## Decision

Pictures are made ahead of time on the owner's machine by a small local image
model and shipped as files. The mod only composes them.

1. **A local model, not a cloud service.** FLUX.2 klein 4B through
   stable-diffusion.cpp on an integrated GPU (Vulkan), in 23 GB of RAM. No
   account, no per-image cost, nothing about the portfolio leaves the machine.
   The install and the recipe live in the owner's `local-image-gen` skill, not
   in this repo.
2. **One reference portrait per character.** Every pose is redrawn from that
   portrait as an image-to-image edit, so the face, costume and proportions
   hold. Prompting each pose from text alone gave a different person each time.
3. **Sprites and backdrops, not whole panels.** A cut-out figure per pose (and
   per mood that moves more than the face) and one backdrop per scene. The
   script format did not change; words, balloons, sound effects and light are
   still lettered by code, because image models cannot be trusted with text.
4. **255-colour PNGs, decoded by the mod.** `scripts/build-comic-sprites.py`
   (Pillow, build time only) shrinks, indexes and measures each picture and
   writes `hooks/sprite-index.js`. `hooks/png.js` is a small inflate and PNG
   reader. 75 sprites and 11 backdrops come to 2.1 MB.
5. **Original characters only.** The household's caped identities are our own
   designs. No character, name or likeness from an existing comic, show or
   real person.

## Rules that must survive a refactor

- **Layout never depends on a picture.** A sprite stands at the drawn figure's
  crown, centre line and stature. So `checkStrip` needs no pictures, and the
  verdict in the `tool.call` hook is the one the drawing reaches.
- **A bad picture costs one figure, never the strip.** Missing, unreadable,
  failing its checksum or not the indexed size: skip it and draw that figure or
  room with the shape painters.
- **Verify the checksum.** A damaged PNG often still inflates to the right
  length. Without the Adler-32 check it was painted as noise.
- **Mirror the second figure.** The shape painters flip the right-hand figure;
  an unmirrored sprite pointed out of the panel and lost its arm at the edge.
- **Cache successes only.** A failed read is retried next draw, and a strip
  painted with a picture missing is not cached as finished.
- **Do not mix styles in a panel.** Shape pests over a painted garden, or a
  shape figure beside a sprite by choice, looked worse than either alone.

## Consequences

- `count` and the quiet moods (`neutral`, `observant`, `pleased`, `calm`) do
  not change the painted strip; a pose other than `stand` shows no mood. The
  skill tells the script writer to carry those in `fx` and the words. Lifting
  either limit takes new pictures and a renderer change: the mood-to-sprite
  choice (`MOOD_SPRITES`, `spriteName`) and the build script's `KEYS` for
  moods, and the backdrop branch in `illustratePanel` for `count`.
- The block-pixel and ASCII renderers still use the old drawn cast. The cat
  was drawn too until he got pictures of his own (`assets/cat/`, one per
  thing a cat does, redrawn from one reference like the staff). He is placed
  by his paws and his middle, not by a crown, and a profile is mirrored so it
  faces into the panel.
- Rebuilding the assets needs the source library on the owner's machine. The
  repo holds the shrunk output and the build script, not the originals.
- The repo is public, so every picture is public. Nothing private may be drawn
  into one.

## Things learned the slow way

- Plugin runtime: files ship through `$.fs.read(path, { as: 'bytes' })`
  (base64, 4 MiB a read); all `Image`s in one tree share 2 MiB decoded; a
  tool's result must be text; the installed mod is a copy keyed to the HEAD
  commit, so `scripts/install-skills.sh` must run again after every merge and
  a new session must be opened.
- Inflate: read the length's extra bits before the distance symbol. Getting
  the order wrong passes small inputs and fails on real files.
- Quantising to 255 colours with one transparent entry is invisible at panel
  size and cuts the files to about a fifth.
- Image generation fills swap. Free the duplicate model files and check memory
  after a batch.
- Test the pure parts in `src/comic-art.test.js` against Node's zlib and the
  files on disk; CI has no Claude Code, so engine tests run only under
  `claude plugin test skills/repo-butler-comic`.

## Alternatives rejected

- **Better code-drawn figures.** Tried three times. The ceiling is the medium.
- **A hosted image API at briefing time.** A network dependency, a cost and a
  privacy question on every briefing, and no consistency between runs.
- **Vector tools or model-written SVG.** Same alignment and consistency
  problems as freehand ASCII, at higher resolution.
- **Whole pre-painted panels.** Cannot carry the day's words or cast.
