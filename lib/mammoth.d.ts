// The browser bundle of mammoth (Word .docx to HTML) ships without types.
declare module "mammoth/mammoth.browser.min.js" {
  const mammoth: {
    convertToHtml(input: {
      arrayBuffer: ArrayBufferLike;
    }): Promise<{ value: string; messages: unknown[] }>;
  };
  export default mammoth;
}
