// Product image processing. On Workers this uses the Cloudflare Images binding, which replaces
// sharp (a native Node library that cannot run on Workers) with the same steps: read the format
// and size, turn phone photos upright (EXIF orientation), fit inside 1600 × 1600 and save WebP.

export interface ImageInfo {
  format: string; // 'jpeg' | 'png' | 'webp' | 'avif' | 'heif' | …
  width: number;
  height: number;
}

export interface ImageProcessor {
  info(bytes: Uint8Array): Promise<ImageInfo>;
  /** Upright, fitted inside maxSide × maxSide without enlarging, encoded as WebP. */
  toWebp(bytes: Uint8Array, options: { maxSide: number; quality: number }): Promise<Uint8Array>;
}

/** The subset of the Workers Images binding used here. */
export interface ImagesBindingLike {
  info(
    stream: ReadableStream<Uint8Array>,
  ): Promise<{ format: string; width?: number; height?: number }>;
  input(stream: ReadableStream<Uint8Array>): {
    transform(options: Record<string, unknown>): {
      output(options: { format: string; quality?: number }): Promise<{ response(): Response }>;
    };
  };
}

const streamOf = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });

export function imagesBindingProcessor(images: ImagesBindingLike): ImageProcessor {
  return {
    async info(bytes) {
      const result = await images.info(streamOf(bytes));
      const format = result.format.replace(/^image\//, '').replace('heic', 'heif');
      return { format, width: result.width ?? 0, height: result.height ?? 0 };
    },
    async toWebp(bytes, options) {
      const result = await images
        .input(streamOf(bytes))
        .transform({ width: options.maxSide, height: options.maxSide, fit: 'scale-down' })
        .output({ format: 'image/webp', quality: options.quality });
      return new Uint8Array(await result.response().arrayBuffer());
    },
  };
}
