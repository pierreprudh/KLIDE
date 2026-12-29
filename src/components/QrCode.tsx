// A pairing code from Rust (`companion::render_qr`): one "0"/"1" string per row.

/** The QR modules as crisp squares; always dark on white so any camera reads it. */
export function QrCode({ rows }: { rows: string[] }) {
  const size = rows.length;
  const quiet = 4;
  const cells: string[] = [];
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x += 1) {
      if (row[x] === "1") cells.push(`M${x + quiet} ${y + quiet}h1v1h-1z`);
    }
  });
  return (
    <svg
      role="img"
      aria-label="Pairing QR code"
      viewBox={`0 0 ${size + quiet * 2} ${size + quiet * 2}`}
      width={184}
      height={184}
      shapeRendering="crispEdges"
      style={{ display: "block", borderRadius: "var(--radius-lg)", background: "#FFFFFF" }}
    >
      <path d={cells.join("")} fill="#1c1c1c" />
    </svg>
  );
}
