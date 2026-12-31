import { randomUUID } from 'node:crypto';
import { assertThat, BusinessRuleError, type Db } from '../db/d1.js';
import type { FastifyInstance, FastifyReply } from '../http/framework.js';
import type { ServerConfig } from '../config.js';
import { requireIdentityRole } from '../identity/routes.js';
import type { FileStore } from '../platform/files.js';
import type { ImageProcessor } from '../platform/images.js';
import { auditStatement } from './admin.js';

const params = {
  type: 'object',
  required: ['id', 'slot'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    slot: { type: 'integer', minimum: 1, maximum: 5 },
  },
} as const;
const maxBytes = 10 * 1024 * 1024;
/** Same ceiling sharp's limitInputPixels gave: larger images are refused, not decoded. */
const maxPixels = 40_000_000;
const formats = new Set(['jpeg', 'png', 'webp', 'avif', 'heif']);

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}

/**
 * Points an image slot at a newly stored file, with its audit entry, in one atomic batch, and
 * returns the key of the file it replaced (to delete afterwards). The batch applies only while
 * the slot still holds the file read just before, so of two uploads to one slot each replaced
 * file is known, and deleted, exactly once; the losing upload simply runs again.
 */
async function pointSlotAt(
  pool: Db,
  image: {
    productId: string;
    slot: number;
    url: string;
    alt: string;
    key: string;
    requestId: string;
    userId: string;
  },
): Promise<string | null> {
  for (let attempt = 1; ; attempt += 1) {
    const before = await pool.query<{ object_key: string | null }>(
      'SELECT object_key FROM catalogue_product_images WHERE product_id=$1 AND slot=$2',
      [image.productId, image.slot],
    );
    const oldKey = before.rows[0]?.object_key ?? null;
    try {
      await pool.batch([
        assertThat(
          '(SELECT object_key FROM catalogue_product_images WHERE product_id=$1 AND slot=$2) IS $3',
          [image.productId, image.slot, oldKey],
          'IMAGE_SLOT_CHANGED',
        ),
        {
          sql: `INSERT INTO catalogue_product_images(product_id,slot,url,alt,object_key)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(product_id,slot) DO UPDATE
        SET url=excluded.url,alt=excluded.alt,object_key=excluded.object_key`,
          params: [image.productId, image.slot, image.url, image.alt, image.key],
        },
        auditStatement(
          { id: image.requestId },
          'product.image_uploaded',
          image.userId,
          image.productId,
        ),
      ]);
      return oldKey;
    } catch (error) {
      const raced = error instanceof BusinessRuleError && error.rule === 'IMAGE_SLOT_CHANGED';
      if (!raced || attempt >= 5) throw error;
    }
  }
}

export interface MediaDependencies {
  /** R2 storage (server/platform/files.ts). */
  files: FileStore | null;
  /** Cloudflare Images (server/platform/images.ts): format/size checks and WebP conversion. */
  images: ImageProcessor | null;
}

export async function registerMediaRoutes(
  app: FastifyInstance,
  pool: Db,
  config: ServerConfig,
  { files, images }: MediaDependencies,
) {
  let publicBase = config.mediaPublicBaseUrl?.replace(/\/$/, '');
  // Local R2 has no public hostname. Expose only generated product photos, never invoice files.
  if (!config.production && !publicBase && files && images) {
    publicBase = '/api/local-media';
    app.get<{ Params: { id: string; slot: number; file: string } }>(
      '/api/local-media/products/:id/:slot/:file',
      {
        schema: {
          params: {
            ...params,
            required: [...params.required, 'file'],
            properties: {
              ...params.properties,
              file: { type: 'string', pattern: '^[a-f0-9-]{36}\\.webp$' },
            },
          },
        },
      },
      async (request, reply) => {
        const { id, slot, file } = request.params;
        const photo = await files.get(`products/${id}/${slot}/${file}`);
        if (!photo) return fail(reply, 404, 'IMAGE_NOT_FOUND', 'Photo not found.');
        return reply.header('Content-Type', 'image/webp').send(photo.bytes);
      },
    );
  }
  app.put<{ Params: { id: string; slot: number } }>(
    '/api/admin/products/:id/images/:slot',
    {
      // The multipart body holds one image of up to 10 MB.
      bodyLimit: maxBytes,
      schema: { tags: ['Admin catalogue'], params, consumes: ['multipart/form-data'] },
    },
    async (request, reply) => {
      const auth = {
        emailPasswordEnabled: true,
        production: config.production,
        allowedOrigins: config.allowedOrigins,
        publicWebUrl: config.publicWebUrl,
        outboxEncryptionKey: config.outboxEncryptionKey,
      };
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      if (!files || !images || !publicBase)
        return fail(reply, 503, 'MEDIA_NOT_CONFIGURED', 'Product image storage is not configured.');
      const exists = await pool.query('SELECT id FROM catalogue_products WHERE id=$1', [
        request.params.id,
      ]);
      if (!exists.rowCount) return fail(reply, 404, 'PRODUCT_NOT_FOUND', 'Product not found.');
      let file;
      try {
        file = await request.file();
      } catch {
        return fail(reply, 400, 'INVALID_IMAGE', 'Upload one image under 10 MB.');
      }
      if (!file || file.fieldname !== 'image')
        return fail(reply, 400, 'INVALID_IMAGE', 'Choose an image file.');
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await file.toBuffer());
      } catch {
        return fail(reply, 400, 'INVALID_IMAGE', 'Upload one image under 10 MB.');
      }
      if (bytes.length > maxBytes) return fail(reply, 400, 'INVALID_IMAGE', 'Image is too large.');
      let output: Uint8Array;
      try {
        const info = await images.info(bytes);
        if (
          !formats.has(info.format || '') ||
          !info.width ||
          !info.height ||
          info.width < 300 ||
          info.height < 300 ||
          info.width * info.height > maxPixels
        )
          return fail(
            reply,
            400,
            'INVALID_IMAGE',
            'Use a clear JPG, PNG, WebP, AVIF or HEIF image at least 300 pixels wide and tall.',
          );
        // Upright (EXIF orientation), fitted inside 1600 × 1600 without enlarging, WebP q82.
        output = await images.toWebp(bytes, { maxSide: 1600, quality: 82 });
      } catch {
        return fail(reply, 400, 'INVALID_IMAGE', 'This image could not be processed.');
      }
      const key = `products/${request.params.id}/${request.params.slot}/${randomUUID()}.webp`;
      const url = `${publicBase}/${key}`;
      // The file is stored first; the database then points at it in one atomic batch. If that
      // batch fails, the new file is deleted again, so no row ever points at a missing file.
      await files.put(key, output, {
        contentType: 'image/webp',
        cacheControl: 'public, max-age=31536000, immutable',
      });
      let oldKey: string | null;
      try {
        oldKey = await pointSlotAt(pool, {
          productId: request.params.id,
          slot: request.params.slot,
          url,
          alt: `${file.filename || 'Toy car'} view ${request.params.slot}`,
          key,
          requestId: request.id,
          userId: session.user.id,
        });
      } catch (error) {
        try {
          await files.delete(key);
        } catch {
          /* Retained for storage cleanup. */
        }
        throw error;
      }
      if (oldKey) {
        try {
          await files.delete(oldKey);
        } catch {
          request.log.warn({ key: oldKey }, 'Could not remove replaced image');
        }
      }
      return reply.code(201).send({ image: { slot: Number(request.params.slot), url } });
    },
  );
}
