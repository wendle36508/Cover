// photos.js - gets a photo from someone's phone ready to upload (used by the dashboard and the update page).

import { fitWithin, PHOTO_MAX_BYTES } from "./dashboard-logic.js?v=20261224a";

/** Shrink a phone photo to at most 1600px on its longest side, turned upright, as a JPG. */
export async function shrinkPhoto(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new Error(`${file.name || "That photo"} couldn't be opened. If it's an iPhone HEIC photo, share it as a JPG (or screenshot it) and try again.`);
  }
  const size = fitWithin(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  canvas.getContext("2d").drawImage(bitmap, 0, 0, size.width, size.height);
  bitmap.close?.();
  for (const quality of [0.86, 0.72, 0.6]) {
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (blob && blob.size <= PHOTO_MAX_BYTES) return new File([blob], "photo.jpg", { type: "image/jpeg" });
  }
  throw new Error("That photo is too big even after shrinking. Try another one.");
}
