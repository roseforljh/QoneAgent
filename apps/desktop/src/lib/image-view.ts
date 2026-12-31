/** Position and scale of a previewed image, relative to its centered, fitted size. */
export interface ImageView { x: number; y: number; scale: number }
export interface Size { width: number; height: number }

export const FITTED_VIEW: ImageView = { x: 0, y: 0, scale: 1 };
const MIN_SCALE = 0.5;

const clamp = (value: number, limit: number) => Math.min(limit, Math.max(-limit, value)) || 0;

/** Scale at which one image pixel is one screen pixel. */
export const actualSizeScale = (natural: Size, fitted: Size) => fitted.width > 0 ? natural.width / fitted.width : 1;

/** Moves the image, keeping it centered while it fits and its edges outside the stage when it does not. */
export function moveImage(view: ImageView, x: number, y: number, fitted: Size, stage: Size): ImageView {
  return {
    scale: view.scale,
    x: clamp(x, Math.max(0, (fitted.width * view.scale - stage.width) / 2)),
    y: clamp(y, Math.max(0, (fitted.height * view.scale - stage.height) / 2)),
  };
}

/** Scales around a point given relative to the stage center. Long images can go well past their actual size. */
export function scaleImage(view: ImageView, target: number, point: { x: number; y: number }, natural: Size, fitted: Size, stage: Size): ImageView {
  const max = Math.max(4, actualSizeScale(natural, fitted) * 3);
  const scale = Math.min(max, Math.max(MIN_SCALE, target));
  const ratio = scale / view.scale;
  return moveImage({ ...view, scale }, point.x - (point.x - view.x) * ratio, point.y - (point.y - view.y) * ratio, fitted, stage);
}
