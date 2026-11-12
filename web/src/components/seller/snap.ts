// Grabs a still from the Studio's own camera feed for a quick lot photo. Opening the phone's camera
// app (input capture) while broadcasting can steal the camera from the live stream, so the Studio
// photographs the item straight from the <video> that is already showing it.

/** Returns a JPEG of the current frame of the first <video> inside `root`, or null if no frame yet. */
export async function snapVideoFrame(root: HTMLElement | null, maxSide = 1600): Promise<File | null> {
  const video = root?.querySelector('video');
  if (!video || !video.videoWidth || !video.videoHeight) return null;
  const scale = Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
  return blob ? new File([blob], `snap-${Date.now()}.jpg`, { type: 'image/jpeg' }) : null;
}
