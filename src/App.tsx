import { ChangeEvent, FormEvent, useEffect, useRef, useState } from "react";
import { createWorker } from "tesseract.js";
import Admin from "./AdminSecure";
import TermsOfUse from "./TermsOfUse";

type Status = "idle" | "processing" | "complete";
type OcrStatus = "idle" | "scanning" | "complete" | "error";
type TextChange = { id: number; from: string; to: string };
type DetectedLine = {
  id: string;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  hasNumber: boolean;
};
type ImageSize = { width: number; height: number };

const MAX_FILE_SIZE = 8 * 1024 * 1024;
const MAX_TEXT_CHANGES = 50;
const SUPPORTED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];

function otsuThreshold(histogram: Uint32Array, pixelCount: number): number {
  let total = 0;
  for (let value = 0; value < 256; value++) total += value * histogram[value];

  let backgroundWeight = 0;
  let backgroundTotal = 0;
  let bestVariance = -1;
  let threshold = 180;
  for (let value = 0; value < 256; value++) {
    backgroundWeight += histogram[value];
    if (backgroundWeight === 0) continue;
    const foregroundWeight = pixelCount - backgroundWeight;
    if (foregroundWeight === 0) break;
    backgroundTotal += value * histogram[value];
    const backgroundMean = backgroundTotal / backgroundWeight;
    const foregroundMean = (total - backgroundTotal) / foregroundWeight;
    const variance = backgroundWeight * foregroundWeight * (backgroundMean - foregroundMean) ** 2;
    if (variance > bestVariance) {
      bestVariance = variance;
      threshold = value;
    }
  }
  return Math.min(220, Math.max(110, threshold + 18));
}

async function preprocessForOcr(selected: File): Promise<{
  image: Blob;
  size: ImageSize;
}> {
  const bitmap = await createImageBitmap(selected);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("Image preprocessing is unavailable in this browser.");

    context.drawImage(bitmap, 0, 0);
    const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
    const histogram = new Uint32Array(256);
    for (let index = 0; index < imageData.data.length; index += 4) {
      histogram[
        Math.min(imageData.data[index], imageData.data[index + 1], imageData.data[index + 2])
      ]++;
    }
    const threshold = otsuThreshold(histogram, canvas.width * canvas.height);
    for (let index = 0; index < imageData.data.length; index += 4) {
      const minimumChannel = Math.min(
        imageData.data[index],
        imageData.data[index + 1],
        imageData.data[index + 2],
      );
      const output = minimumChannel <= threshold ? 0 : 255;
      imageData.data[index] = output;
      imageData.data[index + 1] = output;
      imageData.data[index + 2] = output;
      imageData.data[index + 3] = 255;
    }
    context.putImageData(imageData, 0, 0);

    const image = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error("The image could not be prepared."))),
        "image/png",
      );
    });
    return { image, size: { width: canvas.width, height: canvas.height } };
  } finally {
    bitmap.close();
  }
}

function UploadIcon() {
  return (
    <svg
      aria-hidden="true"
      className="size-6"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth="1.8"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5M5 14.5v3A2.5 2.5 0 007.5 20h9a2.5 2.5 0 002.5-2.5v-3"
      />
    </svg>
  );
}

function CameraIcon() {
  return (
    <svg
      aria-hidden="true"
      className="size-5"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth="1.8"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M3.5 8.5A1.5 1.5 0 015 7h2.1l1.25-2h7.3l1.25 2H19a1.5 1.5 0 011.5 1.5v9A1.5 1.5 0 0119 19H5a1.5 1.5 0 01-1.5-1.5v-9z"
      />
      <circle cx="12" cy="13" r="3.25" />
    </svg>
  );
}

function App() {
  const [adminMode, setAdminMode] = useState(window.location.hash === "#admin");
  const [inviteCode, setInviteCode] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState("");
  const [textChanges, setTextChanges] = useState<TextChange[]>([{ id: 1, from: "", to: "" }]);
  const [resultDataUrl, setResultDataUrl] = useState("");
  const [detectedTexts, setDetectedTexts] = useState<string[]>([]);
  const [detectedLines, setDetectedLines] = useState<DetectedLine[]>([]);
  const [ocrImageSize, setOcrImageSize] = useState<ImageSize | null>(null);
  const [ocrStatus, setOcrStatus] = useState<OcrStatus>("idle");
  const [ocrProgress, setOcrProgress] = useState(0);
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState("");
  const [actionMessage, setActionMessage] = useState("");
  const [termsOpen, setTermsOpen] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(true);
  const [editProgress, setEditProgress] = useState(0);
  const submitControllerRef = useRef<AbortController | null>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const nextChangeIdRef = useRef(2);
  const ocrRunRef = useRef(0);
  const ocrWorkerRef = useRef<Awaited<ReturnType<typeof createWorker>> | null>(null);

  useEffect(() => {
    if (status !== "processing") return;
    setEditProgress(8);
    const interval = window.setInterval(() => {
      setEditProgress((prev) => {
        if (prev >= 95) return 95;
        const step = prev < 45 ? 7 : prev < 75 ? 4 : 1;
        return Math.min(95, prev + step);
      });
    }, 450);
    return () => window.clearInterval(interval);
  }, [status]);

  useEffect(() => {
    const handleHashChange = () => setAdminMode(window.location.hash === "#admin");
    window.addEventListener("hashchange", handleHashChange);
    return () => {
      window.removeEventListener("hashchange", handleHashChange);
      ocrRunRef.current++;
      void ocrWorkerRef.current?.terminate();
    };
  }, []);

  async function detectText(selected: File) {
    const runId = ++ocrRunRef.current;
    const previousWorker = ocrWorkerRef.current;
    ocrWorkerRef.current = null;
    if (previousWorker) {
      await previousWorker.terminate().catch(() => undefined);
    }
    if (runId !== ocrRunRef.current) return;

    setDetectedTexts([]);
    setDetectedLines([]);
    setOcrImageSize(null);
    setOcrStatus("scanning");
    setOcrProgress(0);

    try {
      const worker = await createWorker("eng", undefined, {
        logger(message) {
          if (runId === ocrRunRef.current && message.status === "recognizing text") {
            setOcrProgress(Math.round(message.progress * 100));
          }
        },
      });
      if (runId !== ocrRunRef.current) {
        await worker.terminate();
        return;
      }

      ocrWorkerRef.current = worker;
      const processed = await preprocessForOcr(selected);
      if (runId !== ocrRunRef.current) {
        await worker.terminate();
        return;
      }
      const result = await worker.recognize(processed.image, {}, { blocks: true });
      const lines: DetectedLine[] =
        result.data.blocks?.flatMap((block) =>
          block.paragraphs.flatMap((paragraph) =>
            paragraph.lines
              .filter((line) => line.confidence >= 20)
              .map((line, index) => {
                const text = line.text.replace(/\s+/g, " ").trim();
                return {
                  id: `${line.bbox.x0}-${line.bbox.y0}-${index}-${text}`,
                  text,
                  x: line.bbox.x0,
                  y: line.bbox.y0,
                  width: Math.max(1, line.bbox.x1 - line.bbox.x0),
                  height: Math.max(1, line.bbox.y1 - line.bbox.y0),
                  hasNumber: /\d/.test(text),
                };
              })
              .filter((line) => line.text.length > 0 && line.text.length <= 160),
          ),
        ) ?? [];
      const uniqueLines = Array.from(
        new Map(
          lines.map((line) => [
            `${line.text.toLocaleLowerCase()}-${line.x}-${line.y}-${line.width}-${line.height}`,
            line,
          ]),
        ).values(),
      );
      const editableTexts = Array.from(
        new Map(
          uniqueLines
            
            .map((line) => [line.text.toLocaleLowerCase(), line.text]),
        ).values(),
      );

      if (runId === ocrRunRef.current) {
        setDetectedLines(uniqueLines);
        setOcrImageSize(processed.size);
        setDetectedTexts(editableTexts);
        if (editableTexts.length) {
          setTextChanges((current) => {
            const hasManualInput = current.some((change) => change.from.trim() || change.to.trim());
            if (hasManualInput) return current;

            return editableTexts.slice(0, MAX_TEXT_CHANGES).map((text) => ({
              id: nextChangeIdRef.current++,
              from: text,
              to: "",
            }));
          });
        }
        setOcrStatus(uniqueLines.length ? "complete" : "error");
        setOcrProgress(100);
      }
    } catch {
      if (runId === ocrRunRef.current) {
        setOcrStatus("error");
      }
    } finally {
      const worker = ocrWorkerRef.current;
      if (worker && runId === ocrRunRef.current) {
        ocrWorkerRef.current = null;
        await worker.terminate().catch(() => undefined);
      }
    }
  }

  function emptyTextChange(): TextChange {
    const change = { id: nextChangeIdRef.current, from: "", to: "" };
    nextChangeIdRef.current++;
    return change;
  }

  function toggleDetectedText(text: string) {
    const isSelected = textChanges.some((change) => change.from === text);
    const activeCount = textChanges.filter(
      (change) => change.from.trim() || change.to.trim(),
    ).length;
    if (!isSelected && activeCount >= MAX_TEXT_CHANGES) {
      setError(`You can edit up to ${MAX_TEXT_CHANGES} text selections in one document.`);
      return;
    }
    setError("");

    setTextChanges((current) => {
      const existing = current.find((change) => change.from === text);
      if (existing) {
        const remaining = current.filter((change) => change.id !== existing.id);
        return remaining.length ? remaining : [emptyTextChange()];
      }

      const next = { id: nextChangeIdRef.current++, from: text, to: "" };
      const onlyBlank = current.length === 1 && !current[0].from.trim() && !current[0].to.trim();
      return onlyBlank ? [next] : [...current, next];
    });
  }

  function selectAllDetectedText() {
    setTextChanges((current) => {
      const existingByText = new Map(
        current.filter((change) => change.from.trim()).map((change) => [change.from, change]),
      );
      return detectedTexts.slice(0, MAX_TEXT_CHANGES).map(
        (text) =>
          existingByText.get(text) ?? {
            id: nextChangeIdRef.current++,
            from: text,
            to: "",
          },
      );
    });
    setError("");
  }

  function updateTextChange(id: number, field: "from" | "to", value: string) {
    setTextChanges((current) =>
      current.map((change) => (change.id === id ? { ...change, [field]: value } : change)),
    );
    setError("");
  }

  function removeTextChange(id: number) {
    setTextChanges((current) => {
      const remaining = current.filter((change) => change.id !== id);
      return remaining.length ? remaining : [emptyTextChange()];
    });
    setError("");
  }

  function selectFile(event: ChangeEvent<HTMLInputElement>) {
    const selected = event.target.files?.[0];
    if (!selected) return;

    if (!SUPPORTED_IMAGE_TYPES.includes(selected.type)) {
      event.target.value = "";
      setError("Retype accepts JPG, PNG, or WebP images. PDF is not supported.");
      return;
    }

    if (selected.size > MAX_FILE_SIZE) {
      event.target.value = "";
      setError("Choose an image that is 8 MiB or smaller.");
      return;
    }

    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setFile(selected);
    setPreviewUrl(URL.createObjectURL(selected));
    setTextChanges([emptyTextChange()]);
    setResultDataUrl("");
    setStatus("idle");
    setError("");
    void detectText(selected);
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setTermsAccepted(true);

    const changes = textChanges
      .filter((change) => change.from.trim() && change.to.trim())
      .map((change) => {
        const orig = change.from.trim();
        const match =
          detectedLines.find((l) => l.text.toLowerCase() === orig.toLowerCase()) ||
          detectedLines.find((l) => l.text.toLowerCase().includes(orig.toLowerCase()));
        return {
          from: orig,
          to: change.to.trim(),
          bbox: match
            ? { x: match.x, y: match.y, width: match.width, height: match.height }
            : null,
        };
      });

    if (!inviteCode.trim() || !file || changes.length === 0) {
      setError(
        !inviteCode.trim()
          ? "Enter your invite code to continue."
          : !file
            ? "Add a photo or scan of your document."
            : "Complete at least one original and replacement text pair.",
      );
      return;
    }

    setError("");
    setActionMessage("");
    setStatus("processing");
    const controller = new AbortController();
    submitControllerRef.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 180_000);

    try {
      const formData = new FormData();
      formData.append("inviteCode", inviteCode.trim());
      formData.append("image", file);
      formData.append("changes", JSON.stringify(changes));

      const response = await fetch("/api/edit-text.php", {
        method: "POST",
        body: formData,
        credentials: "same-origin",
        signal: controller.signal,
      });
      const data = (await response.json().catch(() => null)) as {
        image?: string;
        error?: string;
      } | null;

      if (!response.ok) {
        throw new Error(data?.error || "The edit could not be completed. Please try again.");
      }
      if (!data?.image?.startsWith("data:image/")) {
        throw new Error("Retype returned an invalid image.");
      }

      setEditProgress(100);
      setResultDataUrl(data.image);
      setStatus("complete");
    } catch (submitError) {
      setStatus("idle");
      setError(
        submitError instanceof DOMException && submitError.name === "AbortError"
          ? "The edit timed out after 180 seconds. Your request was not retried."
          : submitError instanceof Error
            ? submitError instanceof TypeError
              ? "The connection to the editing server was interrupted. Your request was not retried."
              : submitError.message
            : "The edit could not be completed.",
      );
    } finally {
      submitControllerRef.current = null;
      window.clearTimeout(timeout);
    }
  }

  function resetFile() {
    ocrRunRef.current++;
    void ocrWorkerRef.current?.terminate();
    ocrWorkerRef.current = null;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setFile(null);
    setPreviewUrl("");
    setTextChanges([emptyTextChange()]);
    setDetectedTexts([]);
    setDetectedLines([]);
    setOcrImageSize(null);
    setOcrStatus("idle");
    setOcrProgress(0);
    setResultDataUrl("");
    setStatus("idle");
    if (uploadInputRef.current) uploadInputRef.current.value = "";
    if (cameraInputRef.current) cameraInputRef.current.value = "";
  }

  async function continueEditingResult() {
    if (!resultDataUrl) return;

    try {
      const resultBlob = await fetch(resultDataUrl).then((response) => response.blob());
      const extension =
        resultBlob.type === "image/webp"
          ? "webp"
          : resultBlob.type === "image/jpeg"
            ? "jpg"
            : "png";
      const resultFile = new File([resultBlob], `edited-document.${extension}`, {
        type: resultBlob.type || "image/png",
      });

      if (previewUrl) URL.revokeObjectURL(previewUrl);
      setFile(resultFile);
      setPreviewUrl(URL.createObjectURL(resultFile));
      setTextChanges([emptyTextChange()]);
      setDetectedTexts([]);
      setDetectedLines([]);
      setOcrImageSize(null);
      setOcrStatus("idle");
      setOcrProgress(0);
      setResultDataUrl("");
      setStatus("idle");
      setError("");
      setActionMessage("");
      void detectText(resultFile);
    } catch {
      setActionMessage("This result could not be prepared for another edit.");
    }
  }

  async function shareResult() {
    if (!file || !resultDataUrl) return;

    try {
      const resultBlob = await fetch(resultDataUrl).then((response) => response.blob());
      const resultFile = new File([resultBlob], "edited-document.png", {
        type: resultBlob.type || "image/png",
      });

      if (navigator.share) {
        const shareData: ShareData = {
          title: "My edited document",
          text: "Here is my edited document from Paperwork.",
        };

        if (!navigator.canShare || navigator.canShare({ files: [resultFile] })) {
          shareData.files = [resultFile];
        }

        await navigator.share(shareData);
        setActionMessage("Result shared successfully.");
      } else {
        await navigator.clipboard.writeText(window.location.href);
        setActionMessage("Page link copied to your clipboard.");
      }
    } catch (shareError) {
      if (shareError instanceof DOMException && shareError.name === "AbortError") return;
      setActionMessage("Sharing is not available on this device.");
    }
  }

  function downloadResult() {
    if (!resultDataUrl) return;

    const link = document.createElement("a");
    const mimeType = resultDataUrl.slice(5, resultDataUrl.indexOf(";"));
    const extension =
      mimeType === "image/webp" ? "webp" : mimeType === "image/jpeg" ? "jpg" : "png";
    link.href = resultDataUrl;
    link.download = `edited-document.${extension}`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setActionMessage("Download started.");
  }

  if (adminMode) return <Admin />;

  return (
    <main className="min-h-screen bg-[#f3f1ec] px-4 py-5 text-[#18302b] sm:px-6 sm:py-8">
      <div className="mx-auto flex min-h-[calc(100vh-2.5rem)] max-w-[1120px] flex-col overflow-hidden rounded-[28px] border border-black/5 bg-[#fbfaf7] shadow-[0_24px_80px_rgba(28,45,39,0.12)] sm:min-h-[calc(100vh-4rem)] sm:rounded-[36px]">
        <header className="flex items-center justify-between border-b border-[#18302b]/10 px-6 py-5 sm:px-10">
          <a className="flex items-center gap-3" href="#" aria-label="Paperwork home">
            <span className="grid size-9 place-items-center rounded-xl bg-[#d8ff5f]">
              <span aria-hidden="true" className="text-lg font-bold leading-none">
                P
              </span>
            </span>
            <span className="text-[15px] font-bold tracking-[-0.02em]">paperwork</span>
          </a>
          <div className="flex items-center gap-4 sm:gap-7">
            <button
              className="text-xs font-bold text-[#18302b] underline decoration-[#b3d93d] decoration-2 underline-offset-4 transition hover:decoration-[#18302b] sm:text-sm"
              onClick={() => setTermsOpen(true)}
              type="button"
            >
              Legal Usage &amp; Terms
            </button>
            <a
              className="hidden text-sm font-semibold text-[#18302b]/65 transition hover:text-[#18302b] sm:block"
              href="mailto:hello@paperwork.example"
            >
              Need help?
            </a>
          </div>
        </header>

        <div className="flex flex-1">
          <section className="flex w-full items-center p-6 sm:p-10 lg:p-14">
            <form className="mx-auto w-full max-w-lg" onSubmit={handleSubmit}>
              <div className="mb-8">
                <span className="block text-center text-xs font-bold uppercase tracking-[0.16em] text-[#18302b]/45">
                  Step 01
                </span>
                <label
                  className="mt-2 block text-center text-xl font-semibold tracking-[-0.03em]"
                  htmlFor="invite-code"
                >
                  Enter your invite code
                </label>
                <input
                  id="invite-code"
                  className="mt-4 w-full rounded-2xl border border-[#18302b]/15 bg-white px-5 py-4 font-medium tracking-[0.06em] outline-none transition placeholder:font-normal placeholder:tracking-normal placeholder:text-[#18302b]/30 focus:border-[#18302b] focus:ring-4 focus:ring-[#d8ff5f]/45"
                  value={inviteCode}
                  onChange={(event) => {
                    setInviteCode(event.target.value);
                    setError("");
                  }}
                  placeholder="e.g. PPR-K7NM-4XQH-W9TR"
                  autoComplete="off"
                />
              </div>

              <div>
                <span className="block text-center text-xs font-bold uppercase tracking-[0.16em] text-[#18302b]/45">
                  Step 02
                </span>
                <h2 className="mt-2 text-center text-xl font-semibold tracking-[-0.03em]">
                  Add your document
                </h2>

                {previewUrl ? (
                  <div className="relative mt-4 flex min-h-52 justify-center overflow-hidden rounded-2xl border border-[#18302b]/15 bg-[#e9e6df]">
                    <div className="relative inline-block max-w-full">
                      <img
                        className="block max-h-52 max-w-full object-contain"
                        src={previewUrl}
                        alt="Selected document preview"
                      />
                      {ocrImageSize &&
                        detectedLines.map((line) => (
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute border-2 border-[#1683ff] bg-[#1683ff]/15 shadow-[0_0_0_1px_rgba(255,255,255,0.7)]"
                            key={line.id}
                            style={{
                              left: `${(line.x / ocrImageSize.width) * 100}%`,
                              top: `${(line.y / ocrImageSize.height) * 100}%`,
                              width: `${(line.width / ocrImageSize.width) * 100}%`,
                              height: `${(line.height / ocrImageSize.height) * 100}%`,
                            }}
                            title={line.text}
                          />
                        ))}
                    </div>
                    <div className="absolute inset-x-3 bottom-3 flex items-center justify-between gap-3 rounded-xl bg-[#18302b]/90 px-4 py-3 text-white backdrop-blur">
                      <p className="min-w-0 truncate text-sm font-medium">{file?.name}</p>
                      <button
                        className="shrink-0 text-xs font-bold text-[#d8ff5f] transition hover:text-white"
                        type="button"
                        onClick={resetFile}
                      >
                        Replace
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    className="group mt-4 flex w-full flex-col items-center rounded-2xl border border-dashed border-[#18302b]/25 bg-white px-6 py-8 text-center transition hover:border-[#18302b]/60 hover:bg-[#f8f9f1]"
                    type="button"
                    onClick={() => uploadInputRef.current?.click()}
                  >
                    <span className="grid size-12 place-items-center rounded-2xl bg-[#efffbf] transition group-hover:scale-105">
                      <UploadIcon />
                    </span>
                    <span className="mt-4 font-semibold">Upload from your device</span>
                    <span className="mt-1 text-sm text-[#18302b]/50">
                      JPG, PNG or WebP · up to 8 MiB
                    </span>
                  </button>
                )}

                <input
                  ref={uploadInputRef}
                  className="sr-only"
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  onChange={selectFile}
                />
                <input
                  ref={cameraInputRef}
                  className="sr-only"
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  capture="environment"
                  onChange={selectFile}
                />

                {!file && (
                  <button
                    className="mt-3 flex w-full items-center justify-center gap-2 rounded-2xl border border-[#18302b]/15 px-5 py-3.5 text-sm font-semibold transition hover:border-[#18302b]/40 hover:bg-white"
                    type="button"
                    onClick={() => cameraInputRef.current?.click()}
                  >
                    <CameraIcon />
                    Scan with your camera
                  </button>
                )}
              </div>

              {file && (
                <div className="mt-5 rounded-2xl border border-[#18302b]/10 bg-[#f3f1ec]/70 p-4">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-[0.12em] text-[#18302b]/50">
                        Select text to replace
                      </p>
                      <p className="mt-1 text-sm text-[#18302b]/60">
                        {ocrStatus === "scanning"
                          ? "Analyzing full RGB channels and finding text lines…"
                          : detectedLines.length
                            ? `${detectedLines.length} line${detectedLines.length === 1 ? "" : "s"} highlighted in blue.`
                            : "No text selected. You can type it manually below."}
                      </p>
                    </div>
                    {ocrStatus === "scanning" && (
                      <span className="shrink-0 rounded-full bg-white px-3 py-1 text-xs font-bold">
                        {ocrProgress}%
                      </span>
                    )}
                  </div>

                  {ocrStatus === "scanning" && (
                    <div
                      className="mt-3 h-1.5 overflow-hidden rounded-full bg-[#18302b]/10"
                      role="progressbar"
                      aria-label="Detecting text"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={ocrProgress}
                    >
                      <div
                        className="h-full rounded-full bg-[#b3d93d] transition-[width]"
                        style={{ width: `${Math.max(4, ocrProgress)}%` }}
                      />
                    </div>
                  )}

                  {detectedTexts.length > 0 && (
                    <div className="mt-3">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-xs font-semibold text-[#18302b]/55">
                          {
                            textChanges.filter((change) => detectedTexts.includes(change.from))
                              .length
                          }{" "}
                          nonnumeric selected
                        </span>
                        <button
                          className="text-xs font-bold underline decoration-[#b3d93d] decoration-2 underline-offset-4"
                          type="button"
                          onClick={selectAllDetectedText}
                        >
                          Select first {Math.min(detectedTexts.length, MAX_TEXT_CHANGES)}
                        </button>
                      </div>
                      <div className="mt-2 flex max-h-36 flex-wrap gap-2 overflow-y-auto">
                        {detectedTexts.map((text) => {
                          const selected = textChanges.some((change) => change.from === text);
                          return (
                            <button
                              key={text}
                              className={`rounded-full border px-3 py-2 text-left text-xs font-semibold transition ${
                                selected
                                  ? "border-[#18302b] bg-[#18302b] text-white"
                                  : "border-[#18302b]/15 bg-white hover:border-[#18302b]/45"
                              }`}
                              type="button"
                              aria-pressed={selected}
                              onClick={() => toggleDetectedText(text)}
                            >
                              {text}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <p className="mt-3 text-[11px] text-[#18302b]/45">
                    Minimum-RGB preprocessing helps preserve saturated colored text and symbols.
                    Review every blue highlight; digit-bearing lines are not added to editable rows
                    automatically.
                  </p>
                </div>
              )}

              <div className="mt-6 space-y-3">
                <p className="text-xs text-[#18302b]/50">
                  Only edits with both fields completed will be submitted. Blank replacements are
                  ignored.
                </p>
                {textChanges.map((change, index) => (
                  <div
                    className="rounded-2xl border border-[#18302b]/10 bg-white p-4"
                    key={change.id}
                  >
                    <div className="flex items-center justify-between gap-4">
                      <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-[#18302b]/40">
                        Edit {String(index + 1).padStart(2, "0")}
                      </span>
                      {textChanges.length > 1 && (
                        <button
                          className="text-xs font-bold text-[#b6402c]"
                          type="button"
                          onClick={() => removeTextChange(change.id)}
                        >
                          Remove
                        </button>
                      )}
                    </div>
                    <div className="mt-3 grid gap-4 sm:grid-cols-2">
                      <label className="block">
                        <span className="text-xs font-bold uppercase tracking-[0.12em] text-[#18302b]/50">
                          Original text
                        </span>
                        <input
                          className="mt-2 w-full rounded-xl border border-[#18302b]/15 bg-[#fbfaf7] px-4 py-3.5 font-medium outline-none transition placeholder:text-[#18302b]/30 focus:border-[#18302b] focus:ring-4 focus:ring-[#d8ff5f]/45"
                          value={change.from}
                          onChange={(event) =>
                            updateTextChange(change.id, "from", event.target.value)
                          }
                          placeholder="OPEN NOW"
                          autoComplete="off"
                        />
                      </label>
                      <label className="block">
                        <span className="text-xs font-bold uppercase tracking-[0.12em] text-[#18302b]/50">
                          Replacement text
                        </span>
                        <input
                          className="mt-2 w-full rounded-xl border border-[#18302b]/15 bg-[#fbfaf7] px-4 py-3.5 font-medium outline-none transition placeholder:text-[#18302b]/30 focus:border-[#18302b] focus:ring-4 focus:ring-[#d8ff5f]/45"
                          value={change.to}
                          onChange={(event) =>
                            updateTextChange(change.id, "to", event.target.value)
                          }
                          placeholder="CLOSED"
                          autoComplete="off"
                        />
                      </label>
                    </div>
                  </div>
                ))}
                {textChanges.length < MAX_TEXT_CHANGES && (
                  <button
                    className="w-full rounded-2xl border border-dashed border-[#18302b]/20 px-4 py-3 text-sm font-bold transition hover:border-[#18302b]/45 hover:bg-white"
                    type="button"
                    onClick={() => setTextChanges((current) => [...current, emptyTextChange()])}
                  >
                    Add another text change
                  </button>
                )}
              </div>

              {error && (
                <p className="mt-4 text-sm font-medium text-[#b6402c]" role="alert">
                  {error}
                </p>
              )}

              {status === "complete" ? (
                <div className="mt-6 overflow-hidden rounded-2xl border border-[#18302b]/15 bg-white">
                  <div className="flex items-center justify-between bg-[#d8ff5f] px-5 py-4">
                    <div className="flex items-center gap-3">
                      <span className="grid size-8 shrink-0 place-items-center rounded-full bg-[#18302b] text-white">
                        <svg
                          aria-hidden="true"
                          className="size-4"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth="2.5"
                        >
                          <path strokeLinecap="round" strokeLinejoin="round" d="M5 12.5l4 4L19 7" />
                        </svg>
                      </span>
                      <div>
                        <p className="font-bold">Edit complete</p>
                        <p className="text-xs text-[#18302b]/60">Your result is ready to use</p>
                      </div>
                    </div>
                    <span className="rounded-full bg-white/65 px-2.5 py-1 text-[10px] font-bold uppercase tracking-[0.12em]">
                      Result
                    </span>
                  </div>

                  <div className="p-4">
                    <div className="relative overflow-hidden rounded-xl bg-[#e9e6df]">
                      <img
                        className="h-52 w-full object-contain brightness-[1.03] contrast-[1.04]"
                        src={resultDataUrl}
                        alt="Edited document result"
                      />
                      <span className="absolute left-3 top-3 rounded-full bg-[#18302b]/85 px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-white backdrop-blur">
                        Edited
                      </span>
                    </div>
                    <div className="mt-3 flex items-center justify-between gap-4 text-xs text-[#18302b]/50">
                      <span className="min-w-0 truncate">{file?.name}</span>
                      <span className="shrink-0">Ready now</span>
                    </div>
                    <button
                      className="mt-4 flex w-full items-center justify-center rounded-xl bg-[#18302b] px-4 py-3.5 text-sm font-bold text-white transition hover:bg-[#284a42]"
                      type="button"
                      onClick={continueEditingResult}
                    >
                      Edit this result again
                    </button>
                    <p className="mt-2 text-center text-[11px] text-[#18302b]/45">
                      Continue with the same invite code. Different documents are rejected.
                    </p>
                  </div>

                  {actionMessage && (
                    <p className="px-5 pb-3 text-center text-xs font-semibold" role="status">
                      {actionMessage}
                    </p>
                  )}

                  <div className="grid grid-cols-2 border-t border-[#18302b]/10 bg-[#f8f7f3]">
                    <button
                      className="flex items-center justify-center gap-2 border-r border-[#18302b]/10 px-4 py-4 text-sm font-bold transition hover:bg-[#efffbf]"
                      type="button"
                      onClick={shareResult}
                    >
                      <svg
                        aria-hidden="true"
                        className="size-4"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth="2"
                      >
                        <circle cx="18" cy="5" r="2.5" />
                        <circle cx="6" cy="12" r="2.5" />
                        <circle cx="18" cy="19" r="2.5" />
                        <path d="M8.2 10.8l7.6-4.5M8.2 13.2l7.6 4.5" />
                      </svg>
                      Share
                    </button>
                    <button
                      className="flex items-center justify-center gap-2 px-4 py-4 text-sm font-bold transition hover:bg-[#efffbf]"
                      type="button"
                      onClick={downloadResult}
                    >
                      <svg
                        aria-hidden="true"
                        className="size-4"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth="2"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M12 3v12m0 0l4-4m-4 4l-4-4M5 20h14"
                        />
                      </svg>
                      Download
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="mt-6 flex items-start gap-3">
                    <button
                      aria-checked={termsAccepted}
                      aria-label="Terms agreement status"
                      className={`mt-0.5 grid size-6 shrink-0 place-items-center rounded-md border transition ${
                        termsAccepted
                          ? "border-[#1668e3] bg-[#1668e3] text-white shadow-xs"
                          : "border-[#18302b]/30 bg-white text-transparent"
                      }`}
                      onClick={() => setTermsAccepted((prev) => !prev)}
                      role="checkbox"
                      type="button"
                    >
                      <svg
                        aria-hidden="true"
                        className="size-4"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth="3"
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 12.5l4.5 4.5L19 7" />
                      </svg>
                    </button>
                    <button
                      className="text-left text-xs font-semibold leading-relaxed text-[#18302b]/75 underline decoration-[#b3d93d] decoration-2 underline-offset-4 transition hover:text-[#18302b]"
                      onClick={() => setTermsOpen(true)}
                      type="button"
                    >
                      IF I CLICK SUBMIT ,THAT MEANS I HAVE READ LEGAL USAGE TERMS ABOVE AND  AGREED TO USE THIS FOR GOOD PURPOSES ONLY AND NOT TRY TO DEFRAUD SOME ONE BY MAKING A FAKE DOCUMENT OR RECEIPT TO GET GOODS OR SERVICES FROM THEM.
                    </button>
                  </div>

                  {status === "processing" ? (
                    <div className="mt-4 flex items-center justify-between gap-3 rounded-2xl border border-[#18302b]/15 bg-white px-4 py-3.5 shadow-sm">
                      <div className="flex min-w-0 items-center gap-3">
                        <div className="grid size-12 shrink-0 place-items-center rounded-xl bg-[#dce5f7] text-[#2c4a8c]">
                          <svg aria-hidden="true" className="size-7" fill="currentColor" viewBox="0 0 24 24">
                            <path d="M6 2a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6H6zm7 1.5L18.5 9H13V3.5zM8.5 14a1.5 1.5 0 110-3 1.5 1.5 0 010 3zm-1.5 5l3.5-4.5 2.5 3 2-2.5 3 4H7z" />
                          </svg>
                        </div>
                        <div className="min-w-0">
                          <p className="truncate text-sm font-bold text-[#18302b]">
                            {file?.name || "document.jpg"}
                          </p>
                          <p className="mt-0.5 flex items-center gap-1.5 text-xs font-bold text-[#1668e3]">
                            <span>Editing...</span>
                          </p>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-3">
                        <div className="relative grid size-12 place-items-center">
                          <svg className="size-12 -rotate-90" viewBox="0 0 44 44">
                            <circle cx="22" cy="22" r="18" fill="none" stroke="#e2e8f5" strokeWidth="4" />
                            <circle
                              cx="22"
                              cy="22"
                              r="18"
                              fill="none"
                              stroke="#1668e3"
                              strokeWidth="4"
                              strokeLinecap="round"
                              strokeDasharray={113.1}
                              strokeDashoffset={113.1 - (113.1 * editProgress) / 100}
                            />
                          </svg>
                          <span className="absolute text-[11px] font-extrabold text-[#18302b]">
                            {editProgress}%
                          </span>
                        </div>
                        <button
                          aria-label="Cancel editing"
                          className="grid size-8 place-items-center rounded-full text-[#18302b]/60 transition hover:bg-[#f3f1ec] hover:text-[#18302b]"
                          onClick={() => submitControllerRef.current?.abort()}
                          type="button"
                        >
                          <svg aria-hidden="true" className="size-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2.2">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                          </svg>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      className="mt-3 flex w-full items-center justify-center rounded-2xl bg-[#18302b] px-6 py-4 font-bold text-white transition hover:bg-[#284a42]"
                      type="submit"
                    >
                      Agree & submit document
                    </button>
                  )}
                </>
              )}

              <a
                className="mt-5 block text-center text-sm font-semibold text-[#18302b]/60 underline decoration-[#b3d93d] decoration-2 underline-offset-4 transition hover:text-[#18302b]"
                href="mailto:hello@paperwork.example"
              >
                Contact Us @
              </a>
            </form>
          </section>
        </div>
      </div>
      <TermsOfUse open={termsOpen} onClose={() => setTermsOpen(false)} />
    </main>
  );
}

export default App;
