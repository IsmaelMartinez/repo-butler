#!/usr/bin/env python3
"""Build the comic mod's picture assets from the locally generated library.

The household's portraits and rooms were drawn on the owner's machine by a
small local image model (the local-image-gen skill) and cut out to
transparent sprites. This script shrinks them to panel size, reduces each to
a 255-colour palette PNG, and writes the index illustrate.js lays panels out
from:

  skills/repo-butler-comic/assets/cast/<who>-<key>.png   one per pose or mood
  skills/repo-butler-comic/assets/cat/<act>.png          the cat, one per thing he does
  skills/repo-butler-comic/assets/bg/<scene>.png         one per scene
  skills/repo-butler-comic/hooks/sprite-index.js         sizes and anchors

Usage: build-comic-sprites.py [library-dir]
The library holds cut/<character>-<key>.png, cut/cat-<act>.png and
bg/<name>.png. Needs Pillow,
at build time only; the mod itself decodes the PNGs with hooks/png.js.
"""
import json
import os
import sys

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MOD = os.path.join(ROOT, 'skills', 'repo-butler-comic')
LIBRARY = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser(
    '~/.local/share/local-image-gen/projects/butler-comic')

# A figure of full height measures this many pixels from crown to sole.
STATURE = 400
# cast id -> (the library's name for the character, height beside the butler)
CAST = {
    'reginald': ('butler', 1.0),
    'gardener': ('pruner', 0.97),
    'cook': ('simmer', 0.92),
    'postmaster': ('nightpost', 0.96),
    'under-butler': ('warden', 0.95),
}
# One sprite per pose, and one per mood that changes more than the face.
KEYS = ['stand', 'point', 'wave', 'tray', 'dram', 'teacup', 'facepalm', 'shrug', 'cheer', 'magnify',
        'worried', 'alarmed', 'smug', 'exasperated', 'sleepy']
# scene id -> the library's background
SCENES = {
    'garden-pests': 'garden-pests', 'storm': 'storm', 'garden-clear': 'garden-clear', 'kitchen': 'kitchen',
    'belowstairs': 'belowstairs', 'post-room': 'post-room', 'morning-room': 'morning-room',
    'fireside': 'fireside', 'study': 'study', 'cellar': 'pantry', 'hallway': 'hallway',
}
BG_HEIGHT = 432
# The cat sitting up measures this many pixels, ears to paws.
CAT_SIT = 240
# what the cat is doing -> how tall that leaves him, beside himself sitting
CAT = {
    'sit': 1.0, 'yawn': 1.0, 'groom': 1.0, 'box': 0.9, 'loaf': 0.7, 'sleep': 0.5,
    'stalk': 0.58, 'stretch': 0.7, 'walk': 0.9, 'alarmed': 0.95,
}


def anchors(im):
    """Where the body's centre line and the crown of the head are.

    The crown is found in a narrow band about the torso's centre, so a raised
    arm or a tray held high does not pass for the top of the head.
    """
    solid = im.getchannel('A').point(lambda v: 255 if v > 128 else 0)
    w, h = im.size
    torso = solid.crop((0, int(h * 0.35), w, int(h * 0.6))).resize((w, 1), Image.BOX)
    weights = list(torso.getdata())
    cx = int(sum(i * v for i, v in enumerate(weights)) / max(sum(weights), 1))
    crown = solid.crop((max(0, cx - 18), 0, min(w, cx + 18), h)).getbbox()[1]
    return cx, crown


def palette_png(im, path):
    quantised = im.quantize(colors=255, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.NONE)
    quantised.save(path, 'PNG', optimize=True)
    return os.path.getsize(path)


def main():
    os.makedirs(os.path.join(MOD, 'assets', 'cast'), exist_ok=True)
    os.makedirs(os.path.join(MOD, 'assets', 'bg'), exist_ok=True)
    sprites = {}
    total = 0
    for who, (name, height) in CAST.items():
        for key in KEYS:
            im = Image.open(os.path.join(LIBRARY, 'cut', f'{name}-{key}.png')).convert('RGBA')
            cx, crown = anchors(im)
            k = STATURE * height / (im.height - crown)
            small = im.resize((max(1, round(im.width * k)), max(1, round(im.height * k))), Image.LANCZOS)
            total += palette_png(small, os.path.join(MOD, 'assets', 'cast', f'{who}-{key}.png'))
            # [width, height, the body's centre line, the crown's row]
            sprites[f'{who}-{key}'] = [small.width, small.height, round(cx * k), round(crown * k)]
    cats = {}
    os.makedirs(os.path.join(MOD, 'assets', 'cat'), exist_ok=True)
    for act, height in CAT.items():
        im = Image.open(os.path.join(LIBRARY, 'cut', f'cat-{act}.png')).convert('RGBA')
        im = im.crop(im.getchannel('A').point(lambda v: 255 if v > 128 else 0).getbbox())
        k = CAT_SIT * height / im.height
        small = im.resize((max(1, round(im.width * k)), max(1, round(im.height * k))), Image.LANCZOS)
        total += palette_png(small, os.path.join(MOD, 'assets', 'cat', f'{act}.png'))
        cats[act] = [small.width, small.height]
    backdrops = {}
    for scene, name in SCENES.items():
        im = Image.open(os.path.join(LIBRARY, 'bg', f'{name}.png')).convert('RGB')
        small = im.resize((round(im.width * BG_HEIGHT / im.height), BG_HEIGHT), Image.LANCZOS)
        total += palette_png(small, os.path.join(MOD, 'assets', 'bg', f'{scene}.png'))
        backdrops[scene] = [small.width, small.height]

    lines = [
        '// Generated by scripts/build-comic-sprites.py; do not edit by hand.',
        '// The pictures in ../assets: for each sprite its width, height, the',
        "// body's centre line and the row of the crown of the head; for each",
        '// backdrop its width and height, and the same for each picture of the cat.',
        f'export const STATURE = {STATURE};',
        'export const SPRITE_KEYS = ' + json.dumps(KEYS) + ';',
        'export const SPRITES = {',
        *[f'  {json.dumps(k)}: {json.dumps(v)},' for k, v in sprites.items()],
        '};',
        f'export const CAT_SIT = {CAT_SIT};',
        'export const CATS = {',
        *[f'  {json.dumps(k)}: {json.dumps(v)},' for k, v in cats.items()],
        '};',
        'export const BACKDROPS = {',
        *[f'  {json.dumps(k)}: {json.dumps(v)},' for k, v in backdrops.items()],
        '};',
        '',
    ]
    with open(os.path.join(MOD, 'hooks', 'sprite-index.js'), 'w') as f:
        f.write('\n'.join(lines))
    print(f'{len(sprites)} sprites, {len(cats)} cats, {len(backdrops)} backdrops, {total / 1e6:.2f} MB')


if __name__ == '__main__':
    main()
