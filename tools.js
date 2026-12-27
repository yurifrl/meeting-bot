export function boardChange(blocks, change) {
  if (
    typeof change.label === "string" &&
    change.label.trim() &&
    blocks.length < 250
  ) {
    const i = blocks.length;
    return [
      ...blocks,
      {
        label: change.label.slice(0, 100),
        x: 5 + (i % 3) * 33,
        y: 16 + ((Math.floor(i / 3) * 22) % 68),
      },
    ];
  }
  if (
    !Number.isInteger(change.index) ||
    !blocks[change.index] ||
    !Number.isFinite(change.x) ||
    change.x < 0 ||
    change.x > 76 ||
    !Number.isFinite(change.y) ||
    change.y < 0 ||
    change.y > 80
  )
    throw Error("Invalid canvas move");
  return blocks.map((b, i) =>
    i === change.index ? { ...b, x: change.x, y: change.y } : b,
  );
}
