import { localizeError } from "../../../lib/error-localization";
import { translateCurrent, useLocale } from "../../../localization";
"use client";

import {
  memo,
  useState,
  useEffect,
  useCallback,
  useRef,
  type PropsWithChildren,
} from "react";
import { createPortal } from "react-dom";
import { invoke, isDesktop } from "../../../lib/desktop-bridge";
import { cva, type VariantProps } from "class-variance-authority";
import {
  ImageIcon,
  ImageOffIcon,
  Loader2Icon,
  ShieldAlertIcon,
  XIcon,
} from "lucide-react";
import type {
  ImageMessagePart,
  ImageMessagePartComponent,
} from "@assistant-ui/react";
import { cn } from "../../../lib/utils";
import { useStore } from "../../../store";
import { ImageContextMenu } from "../dock-context-menu";
import { actualSizeScale, FITTED_VIEW, moveImage, scaleImage } from "../../../lib/image-view";

const extensionForMimeType = (mimeType?: string): string => {
  switch (mimeType) {
    case "image/png":
      return "png";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/svg+xml":
      return "svg";
    default:
      return "png";
  }
};

const dataUriToBlob = (dataUri: string): Blob | null => {
  const commaIndex = dataUri.indexOf(",");
  const meta = commaIndex >= 0 ? dataUri.slice(0, commaIndex) : dataUri;
  const data = commaIndex >= 0 ? dataUri.slice(commaIndex + 1) : "";
  const mime =
    meta.match(/data:([^;]+)/i)?.[1]?.toLowerCase() ??
    "application/octet-stream";
  if (!/;base64/i.test(meta)) {
    const parts: BlobPart[] = [];
    let last = 0;
    for (const match of data.matchAll(/(?:%[\da-f]{2})+/gi)) {
      if (match.index > last) parts.push(data.slice(last, match.index));
      const run = match[0];
      const escaped = new Uint8Array(run.length / 3);
      for (let index = 0; index < escaped.length; index++) {
        escaped[index] = Number.parseInt(
          run.slice(index * 3 + 1, index * 3 + 3),
          16,
        );
      }
      parts.push(escaped);
      last = match.index + run.length;
    }
    parts.push(data.slice(last));
    return new Blob(parts, { type: mime });
  }
  let bytes: string;
  try {
    const base64 = data.replace(/%([\da-f]{2})/gi, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    bytes = atob(base64);
  } catch {
    return null;
  }
  const arr = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i);
  return new Blob([arr], { type: mime });
};

const mimeFromImage = (image: string): string | undefined =>
  image.match(/^data:([^;,]+)/i)?.[1]?.toLowerCase();

const defaultFilenameFromImage = (image: string): string => {
  const mime = mimeFromImage(image);
  if (mime) return `image.${extensionForMimeType(mime)}`;
  try {
    const path = new URL(image, document.baseURI).pathname;
    const encodedBasename = path.split("/").pop() ?? "";
    let basename = encodedBasename;
    try {
      basename = decodeURIComponent(encodedBasename);
    } catch {}
    if (/\.(png|jpe?g|webp|gif|svg)$/i.test(basename)) return basename;
  } catch {}
  return "image.png";
};

const saveImagePart = async (
  part: Pick<ImageMessagePart, "image" | "filename">,
): Promise<void> => {
  const filename = part.filename ?? defaultFilenameFromImage(part.image);
  const isDataUri = /^data:/i.test(part.image);
  const native = isDesktop();
  const picker = (window as Window & { showSaveFilePicker?: (options: { suggestedName: string }) => Promise<{ createWritable: () => Promise<{ write: (data: Blob) => Promise<void>; close: () => Promise<void> }> }> }).showSaveFilePicker;
  if (!native && !picker) {
    const blob = isDataUri ? dataUriToBlob(part.image) : null;
    if (isDataUri && !blob) throw new Error(translateCurrent("image.loadFailed"));
    const objectUrl = blob ? URL.createObjectURL(blob) : null;
    const a = document.createElement("a");
    a.href = objectUrl ?? part.image;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    if (objectUrl) setTimeout(() => URL.revokeObjectURL(objectUrl), 40_000);
    return;
  }
  if (native && !isDataUri) {
    // The renderer cannot fetch asset:// files or remote images without CORS; the main process can.
    await invoke("save_image_as", { filename, url: new URL(part.image, document.baseURI).href, title: translateCurrent("image.saveAs") });
    return;
  }
  const blob = isDataUri ? dataUriToBlob(part.image) : await fetch(part.image).then((response) => {
    if (!response.ok) throw new Error(translateCurrent("image.downloadFailed", { status: response.status }));
    return response.blob();
  });
  if (!blob) throw new Error(translateCurrent("image.loadFailed"));
  if (native) {
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const encoded = String(reader.result).split(",", 2)[1];
        if (encoded) resolve(encoded);
        else reject(new Error(translateCurrent("image.loadFailed")));
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    await invoke("save_image_as", { filename, data, title: translateCurrent("image.saveAs") });
    return;
  }
  if (picker) {
    try {
      const file = await picker.call(window, { suggestedName: filename });
      const writable = await file.createWritable();
      await writable.write(blob);
      await writable.close();
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      throw error;
    }
  }
};

function reportSaveError(error: unknown): void {
  useStore.setState({ lastError: localizeError(error) });
}

function saveImageFromContextMenu(src: string, filename?: string): void {
  void saveImagePart({ image: src, filename }).catch(reportSaveError);
}

const imageVariants = cva(
  "aui-image-root relative overflow-hidden rounded-lg",
  {
    variants: {
      variant: {
        outline: "border-border border",
        ghost: "",
        muted: "bg-muted/50",
      },
      size: {
        sm: "max-w-64",
        default: "max-w-96",
        lg: "max-w-[512px]",
        full: "w-full",
      },
    },
    defaultVariants: {
      variant: "outline",
      size: "default",
    },
  },
);

export type ImageRootProps = React.ComponentProps<"div"> &
  VariantProps<typeof imageVariants>;

function ImageRoot({
  className,
  variant,
  size,
  children,
  ...props
}: ImageRootProps) {
  return (
    <div
      data-slot="image-root"
      data-variant={variant}
      data-size={size}
      className={cn(imageVariants({ variant, size, className }))}
      {...props}
    >
      {children}
    </div>
  );
}

type ImagePreviewProps = Omit<React.ComponentProps<"img">, "children"> & {
  containerClassName?: string;
  onNaturalSize?: (width: number, height: number) => void;
};

function ImagePreview({
  className,
  containerClassName,
  onLoad,
  onError,
  onNaturalSize,
  alt,
  src,
  ...props
}: ImagePreviewProps) {
  const { t } = useLocale();
  const imgRef = useRef<HTMLImageElement>(null);
  const [loadedSrc, setLoadedSrc] = useState<string | undefined>(undefined);
  const [errorSrc, setErrorSrc] = useState<string | undefined>(undefined);

  const loaded = loadedSrc === src;
  const error = errorSrc === src;

  useEffect(() => {
    const image = imgRef.current;
    if (typeof src !== "string" || !image?.complete) return;
    if (image.naturalWidth > 0) {
      setLoadedSrc(src);
      onNaturalSize?.(image.naturalWidth, image.naturalHeight);
    }
    else setErrorSrc(src);
  }, [src, onNaturalSize]);

  return (
    <div
      data-slot="image-preview"
      className={cn("relative min-h-32", containerClassName)}
    >
      {!loaded && !error && (
        <div
          data-slot="image-preview-loading"
          className="bg-muted/50 absolute inset-0 flex items-center justify-center"
        >
          <ImageIcon className="text-muted-foreground size-8 animate-pulse" />
        </div>
      )}
      {error ? (
        <div
          data-slot="image-preview-error"
          className="bg-muted/50 absolute inset-0 flex items-center justify-center p-2"
        >
          <ImageOffIcon className="text-muted-foreground size-8" />
        </div>
      ) : (
        <img
          ref={imgRef}
          src={src}
          alt={alt ?? t("image.content")}
          className={cn(
            "block h-auto w-full object-contain",
            !loaded && "invisible",
            className,
          )}
          onLoad={(e) => {
            if (typeof src === "string") {
              setLoadedSrc(src);
              onNaturalSize?.(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight);
            }
            onLoad?.(e);
          }}
          onError={(e) => {
            if (typeof src === "string") setErrorSrc(src);
            onError?.(e);
          }}
          {...props}
        />
      )}
    </div>
  );
}

function ImageFilename({
  className,
  children,
  ...props
}: React.ComponentProps<"span">) {
  if (!children) return null;

  return (
    <span
      data-slot="image-filename"
      className={cn(
        "text-muted-foreground block truncate px-2 py-1.5 text-xs",
        className,
      )}
      {...props}
    >
      {children}
    </span>
  );
}

type ImageZoomProps = PropsWithChildren<{
  src: string;
  alt?: string;
  filename?: string;
}>;

export function ImageLightbox({ src, alt, filename, onClose, children }: {
  src: string;
  alt: string;
  filename?: string;
  onClose: () => void;
  children?: React.ReactNode;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const { t } = useLocale();
  const overlayRef = useRef<HTMLDivElement>(null);
  const [failedSrc, setFailedSrc] = useState<string>();
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const dragRef = useRef<{ x: number; y: number } | null>(null);
  const [view, setView] = useState(FITTED_VIEW);

  const sizes = () => {
    const image = imageRef.current, stage = stageRef.current;
    if (!image || !stage) return;
    return {
      natural: { width: image.naturalWidth, height: image.naturalHeight },
      fitted: { width: image.offsetWidth, height: image.offsetHeight },
      stage: { width: stage.clientWidth, height: stage.clientHeight },
    };
  };
  const zoomTo = (event: React.MouseEvent, target: (scale: number, actual: number) => number) => {
    const size = sizes();
    if (!size) return;
    const rect = stageRef.current!.getBoundingClientRect();
    const point = { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 };
    const actual = actualSizeScale(size.natural, size.fitted);
    setView((current) => scaleImage(current, target(current.scale, actual), point, size.natural, size.fitted, size.stage));
  };

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const focusables = overlayRef.current?.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      const first = focusables?.[0];
      const last = focusables?.[focusables.length - 1];
      if (!first || !last) return;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  useEffect(() => {
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    return () => {
      document.body.style.overflow = originalOverflow;
    };
  }, []);

  return createPortal(
    <div
      ref={overlayRef}
      data-slot="image-zoom-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t("image.preview")}
      className="aui-image-zoom-overlay fade-in animate-in fixed inset-0 z-50 flex flex-col gap-3 bg-black/90 p-4 duration-200 sm:p-6"
      onClick={onClose}
      onWheel={(event) => {
        // React bubbles through the portal, so the list that opened the preview must not scroll.
        event.stopPropagation();
        // A touchpad pinch arrives as Ctrl + wheel with much smaller steps.
        const factor = Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.002));
        zoomTo(event, (scale) => scale * factor);
      }}
    >
      <div className="flex h-10 w-full shrink-0 items-center justify-end gap-2" onClick={(event) => event.stopPropagation()}>
        {children && <div className="me-auto text-xs tabular-nums text-white/55">{children}</div>}
        <button
          ref={closeRef}
          type="button"
          data-slot="image-close"
          aria-label={t("image.closePreview")}
          title={t("image.close")}
          onClick={onClose}
          className="inline-flex size-10 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
        >
          <XIcon className="size-5" />
        </button>
      </div>
      <div ref={stageRef} className="flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden">
        {failedSrc === src
          ? <ImageOffIcon className="size-10 text-white/40" aria-label={t("image.loadFailed")} />
          : <ImageContextMenu src={src} onSave={() => saveImageFromContextMenu(src, filename)}>
              <img
                ref={imageRef}
                data-slot="image-zoom-content"
                src={src}
                alt={alt ?? t("image.content")}
                className={cn(
                  "aui-image-zoom-content max-h-full max-w-full object-contain",
                  view.scale > 1 && "cursor-grab touch-none active:cursor-grabbing",
                )}
                style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
                draggable={view.scale <= 1}
                onClick={(event) => event.stopPropagation()}
                onDoubleClick={(event) => zoomTo(event, (scale, actual) => scale !== 1 ? 1 : actual > 1.05 ? actual : 2)}
                onPointerDown={(event) => {
                  if (event.button !== 0 || view.scale <= 1) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  dragRef.current = { x: event.clientX - view.x, y: event.clientY - view.y };
                }}
                onPointerMove={(event) => {
                  const drag = dragRef.current, size = drag && sizes();
                  if (!drag || !size) return;
                  const x = event.clientX - drag.x, y = event.clientY - drag.y;
                  setView((current) => moveImage(current, x, y, size.fitted, size.stage));
                }}
                onPointerUp={() => { dragRef.current = null; }}
                onPointerCancel={() => { dragRef.current = null; }}
                onError={() => setFailedSrc(src)}
              />
            </ImageContextMenu>}
      </div>
    </div>,
    document.body,
  );
}

function ImageZoom({ src, alt, filename, children }: ImageZoomProps) {
  const { t } = useLocale();
  const [isOpen, setIsOpen] = useState(false);
  const triggerRef = useRef<HTMLDivElement>(null);
  const handleClose = useCallback(() => {
    setIsOpen(false);
    triggerRef.current?.focus();
  }, []);

  return <>
    <ImageContextMenu src={src} onSave={() => saveImageFromContextMenu(src, filename)}>
    <div
      ref={triggerRef}
      onClick={() => setIsOpen(true)}
      onKeyDown={(event) => {
        if (event.key === "Enter") { event.preventDefault(); setIsOpen(true); }
        else if (event.key === " ") event.preventDefault();
      }}
      onKeyUp={(event) => { if (event.key === " ") setIsOpen(true); }}
      role="button"
      tabIndex={0}
      className="aui-image-zoom-trigger cursor-pointer"
      aria-label={t("image.openPreview")}
    >
      {children}
    </div>
    </ImageContextMenu>
    {isOpen && <ImageLightbox src={src} alt={alt ?? t("image.preview")} filename={filename} onClose={handleClose} />}
  </>;
}

function ImageGenerating({ className }: { className?: string }) {
  const { t } = useLocale();
  return (
    <div
      data-slot="image-generating"
      className={cn(
        "bg-muted/50 flex min-h-32 items-center justify-center p-4",
        className,
      )}
    >
      <Loader2Icon className="text-muted-foreground size-8 animate-spin" />
      <span className="sr-only">{t("image.generating")}</span>
    </div>
  );
}

function ImageContentFilterError({
  className,
  reason,
}: {
  className?: string;
  reason?: string;
}) {
  const { t } = useLocale();
  return (
    <div
      data-slot="image-content-filter-error"
      className={cn(
        "bg-muted/50 flex min-h-32 flex-col items-center justify-center gap-2 p-4 text-center",
        className,
      )}
    >
      <ShieldAlertIcon className="text-muted-foreground size-8" />
      <p className="text-sm font-medium">{t("image.generationFailed")}</p>
      {reason && <p className="text-muted-foreground text-xs">{reason}</p>}
    </div>
  );
}

const ImageImpl: ImageMessagePartComponent = (props) => {
  const { t } = useLocale();
  const { image, filename, status } = props;

  if (status?.type === "running") {
    return (
      <ImageRoot>
        <ImageGenerating />
        <ImageFilename>{filename}</ImageFilename>
      </ImageRoot>
    );
  }

  if (status?.type === "incomplete" && status.reason === "content-filter") {
    return (
      <ImageRoot>
        <ImageContentFilterError reason={t("image.providerBlocked")} />
      </ImageRoot>
    );
  }

  if (status?.type === "incomplete") {
    return (
      <ImageRoot>
        <ImageContentFilterError reason={t(status.reason === "error" ? "image.generationFailed" : "image.loadFailed")} />
        <ImageFilename>{filename}</ImageFilename>
      </ImageRoot>
    );
  }

  return (
    <ImageRoot>
      <ImageZoom src={image} alt={filename || t("image.content")} filename={filename}>
        <ImagePreview src={image} alt={filename || t("image.content")} />
      </ImageZoom>
      <ImageFilename>{filename}</ImageFilename>
    </ImageRoot>
  );
};

const Image = memo(ImageImpl) as unknown as ImageMessagePartComponent & {
  Root: typeof ImageRoot;
  Preview: typeof ImagePreview;
  Filename: typeof ImageFilename;
  Zoom: typeof ImageZoom;
  Generating: typeof ImageGenerating;
  ContentFilterError: typeof ImageContentFilterError;
};

Image.displayName = "Image";
Image.Root = ImageRoot;
Image.Preview = ImagePreview;
Image.Filename = ImageFilename;
Image.Zoom = ImageZoom;
Image.Generating = ImageGenerating;
Image.ContentFilterError = ImageContentFilterError;

export {
  Image,
  ImageRoot,
  ImagePreview,
  ImageFilename,
  ImageZoom,
  ImageGenerating,
  ImageContentFilterError,
  imageVariants,
};
