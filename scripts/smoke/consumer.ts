import { extractPdf, extractPdfText } from "sovereign-pdf-extract";
import type {
  EscalationItem,
  OcrAdapter,
  PdfExtraction,
  PdfReviewReport,
  VisionCallback,
} from "sovereign-pdf-extract";

export async function consume(
  bytes: Uint8Array,
  ocr?: OcrAdapter,
  escalate?: VisionCallback,
): Promise<{ text: string; review?: PdfReviewReport; escalations?: EscalationItem[] }> {
  const text: string = await extractPdfText(bytes);
  const res: PdfExtraction = await extractPdf(bytes, {
    review: true,
    layout: true,
    ...(ocr !== undefined ? { ocr } : {}),
    ...(escalate !== undefined ? { escalate } : {}),
  });
  return {
    text,
    ...(res.review !== undefined ? { review: res.review } : {}),
    ...(res.escalations !== undefined ? { escalations: res.escalations } : {}),
  };
}
