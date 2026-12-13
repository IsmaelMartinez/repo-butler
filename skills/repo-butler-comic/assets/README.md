# The comic's pictures

`cast/` holds one sprite per member of staff per pose or mood, cut out to a transparent background. `cat/` holds the cat, one picture per thing he does. `bg/` holds one backdrop per scene. They are 255-colour PNGs, small enough for the mod to decode itself (`hooks/png.js`).

The characters are original designs. They and their rooms were drawn on the owner's machine by a small local image model (FLUX.2 klein 4B through stable-diffusion.cpp), each pose redrawn from one reference portrait so a character stays the same person, then shrunk and indexed by `scripts/build-comic-sprites.py`, which writes `hooks/sprite-index.js`. Do not edit the files here by hand: change the library and run the script again.
