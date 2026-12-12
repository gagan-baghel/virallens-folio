import { createCanvas } from "@napi-rs/canvas";

// A two-page, public-domain synthetic fixture assembled without parser dependencies.
export function handbook(days: number) {
  return fixturePDF([
    "BT /F1 18 Tf 55 720 Td (Northline / Operating Handbook) Tj 0 -35 Td /F1 12 Tf (Travel and expenses - internal edition) Tj ET",
    "BT /F1 18 Tf 55 720 Td (Expense policy) Tj 0 -46 Td /F1 12 Tf (Expense category               Reimbursement limit) Tj 0 -20 Td (Evening meals                  USD 45 per person) Tj 0 -45 Td (Expense claims must be submitted within " +
      days +
      " days of the transaction.) Tj ET",
  ]);
}

export function resume(project = "Inventory Tracker") {
  return fixturePDF([
    "BT /F1 24 Tf 55 720 Td (Mira Rowan) Tj 0 -35 Td /F1 12 Tf (Software Engineer) Tj ET",
    "BT /F1 18 Tf 55 720 Td (Projects) Tj 0 -35 Td /F1 12 Tf (Built " +
      project +
      " for warehouse staff.) Tj ET",
  ]);
}

export function operationsPDF(pages: number) {
  return fixturePDF(
    Array.from({ length: pages }, (_, i) => {
      const text =
        i + 1 === pages
          ? "Warranty approval code ALPHA-497."
          : "This operations manual records maintenance checks on page " +
            (i + 1) +
            ".";
      return "BT /F1 12 Tf 55 720 Td (" + text + ") Tj ET";
    }),
  );
}

export function mixedOperationsPDF() {
  const canvas = createCanvas(960, 320);
  const context = canvas.getContext("2d");
  context.fillStyle = "white";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "black";
  context.font = "bold 48px sans-serif";
  context.fillText("Warehouse inspection", 40, 100);
  context.font = "40px sans-serif";
  context.fillText("Inspection interval: every 42 days.", 40, 185);
  return fixturePDF(
    [
      "BT /F1 12 Tf 55 720 Td (Warehouse operations handbook) Tj ET",
      "q 520 0 0 173 46 510 cm /Scan Do Q BT /F1 10 Tf 270 30 Td (Page 2 of 3) Tj ET",
      "BT /F1 12 Tf 55 720 Td (Dispatch authorization code FINAL-320.) Tj ET",
    ],
    {
      bytes: canvas.toBuffer("image/jpeg"),
      width: canvas.width,
      height: canvas.height,
    },
  );
}

function fixturePDF(
  streams: string[],
  image?: { bytes: Buffer; width: number; height: number },
) {
  const font = streams.length + 3;
  const imageRef = image
    ? ` /XObject << /Scan ${font + streams.length + 1} 0 R >>`
    : "";
  const pages = streams.map((_, index) => index + 3 + " 0 R").join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${streams.length} /Kids [${pages}] >>`,
    ...streams.map(
      (_, index) =>
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >>${imageRef} >> /Contents ${font + index + 1} 0 R >>`,
    ),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...streams.map(
      (s) => "<< /Length " + s.length + " >>\nstream\n" + s + "\nendstream",
    ),
  ];
  if (image) {
    const encoded = image.bytes.toString("hex") + ">";
    objects.push(`<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter [/ASCIIHexDecode /DCTDecode] /Length ${encoded.length} >>
stream
${encoded}
endstream`);
  }
  let file = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((o, i) => {
    offsets.push(file.length);
    file += i + 1 + " 0 obj\n" + o + "\nendobj\n";
  });
  const xref = file.length;
  file +=
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets
      .slice(1)
      .map((n) => String(n).padStart(10, "0") + " 00000 n \n")
      .join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n` +
    xref +
    "\n%%EOF\n";
  return Buffer.from(file);
}
