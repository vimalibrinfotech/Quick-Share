import { zipSync, strToU8 } from "fflate";
import { crc32, deflateSync } from "node:zlib";

// Small, real files of each previewable type, built in memory for the tests.

// A small gradient PNG, encoded properly (zlib data and CRCs).
function makePng(width = 48, height = 32) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x++)
      row.set([89 + x * 3, 66 + y * 4, 214], 1 + x * 3);
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
export const png = makePng();

// A one-page PDF with a line of text, with a correct cross-reference table.
export function pdf(text = "Hello from Velora") {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    null,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = "BT /F1 18 Tf 30 100 Td (" + text + ") Tj ET";
  objects[3] = "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream";
  let out = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += i + 1 + " 0 obj\n" + body + "\nendobj\n";
  });
  const xref = out.length;
  out += "xref\n0 " + (objects.length + 1) + "\n0000000000 65535 f \n";
  for (const o of offsets) out += String(o).padStart(10, "0") + " 00000 n \n";
  out += "trailer\n<< /Size " + (objects.length + 1) + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";
  return Buffer.from(out, "latin1");
}

const xmlHead = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

// A Word document with a bold title, a paragraph and text that looks like a script.
export function docx() {
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const para = (t, bold) =>
    "<w:p><w:r>" + (bold ? "<w:rPr><w:b/></w:rPr>" : "") + '<w:t xml:space="preserve">' + t + "</w:t></w:r></w:p>";
  return Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8(
        xmlHead +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
          "</Types>",
      ),
      "_rels/.rels": strToU8(
        xmlHead +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
          "</Relationships>",
      ),
      "word/document.xml": strToU8(
        xmlHead +
          "<w:document " + W + "><w:body>" +
          para("Quarterly report", true) +
          para("Velora docx paragraph for the preview test.") +
          para("&lt;script&gt;window.pwned = true&lt;/script&gt;") +
          "</w:body></w:document>",
      ),
    }),
  );
}

// An Excel workbook with two sheets: "Budget" (shared strings and numbers) and "Notes".
export function xlsx() {
  const sheet = (rows) =>
    xmlHead +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    rows.map((cells, r) => '<row r="' + (r + 1) + '">' + cells.join("") + "</row>").join("") +
    "</sheetData></worksheet>";
  return Buffer.from(
    zipSync({
      "xl/workbook.xml": strToU8(
        xmlHead +
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
          '<sheet name="Budget" sheetId="1" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId2"/>' +
          "</sheets></workbook>",
      ),
      "xl/_rels/workbook.xml.rels": strToU8(
        xmlHead +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>' +
          '<Relationship Id="rId2" Type="worksheet" Target="worksheets/sheet2.xml"/>' +
          "</Relationships>",
      ),
      "xl/sharedStrings.xml": strToU8(
        xmlHead +
          '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Item</t></si><si><t>Cost</t></si><si><t>Laptop stand</t></si></sst>',
      ),
      "xl/worksheets/sheet1.xml": strToU8(
        sheet([
          ['<c r="A1" t="s"><v>0</v></c>', '<c r="B1" t="s"><v>1</v></c>'],
          ['<c r="A2" t="s"><v>2</v></c>', '<c r="B2"><v>1299</v></c>'],
        ]),
      ),
      "xl/worksheets/sheet2.xml": strToU8(
        sheet([['<c r="A1" t="inlineStr"><is><t>Second sheet cell</t></is></c>']]),
      ),
    }),
  );
}

// A zip with a folder.
export function zip() {
  return Buffer.from(
    zipSync({
      "docs/": new Uint8Array(0),
      "docs/readme.txt": strToU8("Read me"),
      "photo.png": new Uint8Array(png),
    }),
  );
}

export const files = () => [
  { name: "chart.png", mimeType: "image/png", buffer: png },
  { name: "report.pdf", mimeType: "application/pdf", buffer: pdf() },
  { name: "report.docx", mimeType: "application/octet-stream", buffer: docx() },
  { name: "budget.xlsx", mimeType: "application/octet-stream", buffer: xlsx() },
  { name: "bundle.zip", mimeType: "application/zip", buffer: zip() },
  { name: "cities.csv", mimeType: "text/csv", buffer: Buffer.from('city,people\nMumbai,"21,000,000"\nPune,7000000\n') },
  { name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("# Trip notes\n\n- Pack charger\n- **Book** tickets\n") },
  { name: "page.html", mimeType: "text/html", buffer: Buffer.from("<script>window.pwned = true</script><h1>Hi</h1>") },
];
