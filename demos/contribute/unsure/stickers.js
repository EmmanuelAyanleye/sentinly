// A sticker comes as "shape-colour", like star-red. Nothing the app answers says so.
const SHAPES = new Set(["star", "heart"]);
const COLOURS = new Set(["red", "blue"]);

export function stickerFrom(body) {
  const [shape, colour] = String(body?.pick ?? "").split("-");
  return SHAPES.has(shape) && COLOURS.has(colour) ? `${shape}-${colour}` : undefined;
}
