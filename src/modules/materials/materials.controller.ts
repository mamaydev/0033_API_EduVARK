import type { Request, RequestHandler } from 'express';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { AppError, unauthorized } from '../../lib/errors';
import type { AuthContext } from '../../types/auth';
import { uuidSchema } from '../topics/topics.schema';
import * as materialsService from './materials.service';

function auth(req: Request): AuthContext {
  if (!req.auth) {
    throw unauthorized('UNAUTHENTICATED', 'Token akses diperlukan.');
  }
  return req.auth;
}

function contentDisposition(material: { title: string; object_key: string | null }): string {
  const extension = path.extname(material.object_key ?? '');
  const base = material.title.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const ascii = (base.trim() || 'materi') + extension;
  const utf8 = encodeURIComponent(material.title + extension);
  return 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + utf8;
}

export const downloadMaterialContentHandler: RequestHandler = async (req, res, next) => {
  const pending = new AbortController();
  const cancel = () => pending.abort();
  res.once('close', cancel);
  try {
    const context = auth(req);
    const materialId = uuidSchema.parse(req.params.id);
    const rangeHeader =
      typeof req.headers.range === 'string' ? req.headers.range : undefined;
    const ifRangeHeader =
      typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined;

    let resolved: materialsService.ResolvedFileContent;
    try {
      resolved = await materialsService.resolveFileContent(context, materialId, {
        range: rangeHeader,
        ifRange: ifRangeHeader,
        head: req.method === 'HEAD',
        signal: pending.signal,
      });
    } catch (error) {
      if (error instanceof AppError && error.code === 'RANGE_NOT_SATISFIABLE') {
        const size = (error.details as { size?: number } | undefined)?.size;
        if (typeof size === 'number') {
          res.setHeader('Content-Range', 'bytes */' + size);
          res.setHeader('Accept-Ranges', 'bytes');
        }
      }
      throw error;
    }

    const { info, range, body } = resolved;
    if (res.destroyed) {
      body?.destroy();
      return;
    }
    const length = range ? range.end - range.start + 1 : info.size;
    res.status(range ? 206 : 200);
    res.setHeader('Content-Type', info.contentType);
    res.setHeader('Content-Length', String(length));
    res.setHeader('Content-Disposition', contentDisposition(resolved.material));
    // Isi materi privat tidak boleh tersimpan di cache klien/proxy mana pun.
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Authorization');
    res.setHeader('Accept-Ranges', 'bytes');
    if (info.etag) res.setHeader('ETag', info.etag);
    if (range) {
      res.setHeader(
        'Content-Range',
        'bytes ' + range.start + '-' + range.end + '/' + info.size,
      );
    }

    if (!body) {
      res.end();
      return;
    }
    // Closing the client connection also releases the upstream object stream.
    pipeline(body, res, (error) => {
      if (error && !res.destroyed) res.destroy(error);
    });
  } catch (error) {
    if (!pending.signal.aborted) next(error);
  } finally {
    // Once streaming starts, pipeline owns cancellation in both directions.
    res.off('close', cancel);
  }
};

export const getMaterialLinkTargetHandler: RequestHandler = async (req, res, next) => {
  try {
    const context = auth(req);
    const materialId = uuidSchema.parse(req.params.id);
    const url = await materialsService.resolveLinkTarget(context, materialId);
    // Tujuan tautan bisa berubah bila izin dicabut pada permintaan berikutnya.
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Authorization');
    res.status(200).json({ data: { url } });
  } catch (error) {
    next(error);
  }
};
