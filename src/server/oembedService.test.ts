import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { getVideoPreview, clearOembedCacheForTesting } from './oembedService.ts';
import { safeThumbnailUrlSchema } from './creatorsSchemas.ts';
import { adaptVideoSubmissionToTikTokVideo } from '../utils/videoAdapter.ts';

const originalFetch = globalThis.fetch;

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('P1 oEmbed & TikTok metadata resolution', () => {
  beforeEach(() => {
    clearOembedCacheForTesting();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearOembedCacheForTesting();
  });

  test('TikTok with complete metadata extracts real title, author, handle, thumbnail, and video ID', async () => {
    const thumb =
      'https://p16-sign-va.tiktokcdn.com/obj/tos-maliva-p-0068/sample-cover?x-expires=1893456000&x-signature=abc123';
    globalThis.fetch = (async () =>
      mockJsonResponse({
        title: 'Ceviche clásico frente al mar en Huanchaco',
        author_name: 'Viajero del Norte',
        author_unique_id: 'viajerodelnorte',
        author_url: 'https://www.tiktok.com/@viajerodelnorte',
        embed_product_id: '7391827391827391827',
        thumbnail_url: thumb,
        width: 325,
        height: 578,
      })) as typeof fetch;

    const result = await getVideoPreview(
      'https://www.tiktok.com/@viajerodelnorte/video/7391827391827391827'
    );

    assert.equal(result.success, true);
    assert.equal(result.state, 'ready');
    assert.equal(result.data?.platform, 'tiktok');
    assert.equal(result.data?.videoId, '7391827391827391827');
    assert.equal(result.data?.title, 'Ceviche clásico frente al mar en Huanchaco');
    assert.equal(result.data?.authorName, 'Viajero del Norte');
    assert.equal(result.data?.authorHandle, 'viajerodelnorte');
    assert.equal(result.data?.thumbnailUrl, thumb);
    assert.equal(result.data?.metadata?.oembedAvailable, true);
    assert.equal(result.data?.metadata?.fromCache, false);
    assert.equal(result.data?.metadata?.hasThumbnail, true);
    assert.equal(result.data?.metadata?.hasTitle, true);
    assert.equal(result.data?.metadata?.hasAuthorName, true);
    assert.equal(result.data?.metadata?.hasAuthorHandle, true);
    assert.equal(result.data?.metadata?.warning, undefined);
  });

  test('TikTok without thumbnail leaves thumbnailUrl undefined and reports warning honestly', async () => {
    globalThis.fetch = (async () =>
      mockJsonResponse({
        title: 'Atardecer en Chan Chan',
        author_name: 'Rutas Norte',
        author_unique_id: 'rutasnorte',
        embed_product_id: '7391827391827391828',
      })) as typeof fetch;

    const result = await getVideoPreview(
      'https://www.tiktok.com/@rutasnorte/video/7391827391827391828'
    );

    assert.equal(result.success, true);
    assert.equal(result.state, 'ready');
    assert.equal(result.data?.thumbnailUrl, undefined);
    assert.equal(result.data?.metadata?.hasThumbnail, false);
    assert.ok(result.data?.metadata?.warning?.includes('miniatura'));
  });

  test('TikTok without title/description never fabricates a placeholder title', async () => {
    globalThis.fetch = (async () =>
      mockJsonResponse({
        title: '   ',
        author_name: 'Creador Trujillo',
        author_unique_id: 'creadortrujillo',
        embed_product_id: '7391827391827391829',
        thumbnail_url: 'https://p16-sign.tiktokcdn-us.com/cover.jpg',
      })) as typeof fetch;

    const result = await getVideoPreview(
      'https://www.tiktok.com/@creadortrujillo/video/7391827391827391829'
    );

    assert.equal(result.success, true);
    assert.equal(result.state, 'ready');
    assert.equal(result.data?.title, undefined);
    assert.equal(result.data?.metadata?.hasTitle, false);
    assert.ok(result.data?.metadata?.warning?.includes('descripción'));
  });

  test('TikTok oEmbed 500 error with numeric ID degrades safely without fabricating metadata and does not cache', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('Internal Server Error', { status: 500 });
    }) as typeof fetch;

    const url = 'https://www.tiktok.com/@autorreal/video/7391827391827391830';
    const first = await getVideoPreview(url);
    assert.equal(first.success, true);
    assert.equal(first.state, 'ready');
    assert.equal(first.data?.title, undefined);
    assert.equal(first.data?.authorName, undefined);
    assert.equal(first.data?.thumbnailUrl, undefined);
    assert.equal(first.data?.authorHandle, 'autorreal');
    assert.equal(first.data?.metadata?.oembedAvailable, false);
    assert.ok(first.data?.metadata?.warning);

    const second = await getVideoPreview(url);
    assert.equal(calls, 2, 'Degraded fallback responses must not be cached');
    assert.equal(second.data?.metadata?.oembedAvailable, false);
  });

  test('TikTok invalid URL returns invalid_format without calling fetch', async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return mockJsonResponse({});
    }) as typeof fetch;

    const result = await getVideoPreview('https://evil.example.com/not-a-tiktok');
    assert.equal(result.success, false);
    assert.equal(result.state, 'invalid_format');
    assert.equal(called, false);
  });

  test('TikTok 404/expired/private returns unavailable state', async () => {
    globalThis.fetch = (async () => new Response('Not Found', { status: 404 })) as typeof fetch;

    const result = await getVideoPreview(
      'https://www.tiktok.com/@deleteduser/video/7391827391827391831'
    );
    assert.equal(result.success, false);
    assert.equal(result.state, 'unavailable');
    assert.ok(result.message?.includes('privado') || result.message?.includes('eliminado'));
  });

  test('TikTok strips unsafe, non-HTTPS, or private thumbnail URLs', async () => {
    const cases = [
      'http://p16-sign.tiktokcdn.com/insecure.jpg',
      'https://127.0.0.1/secret.jpg',
      'https://localhost/local.jpg',
      'javascript:alert(1)',
    ];

    for (let i = 0; i < cases.length; i += 1) {
      clearOembedCacheForTesting();
      globalThis.fetch = (async () =>
        mockJsonResponse({
          title: 'Prueba seguridad',
          author_name: 'Test',
          author_unique_id: 'testuser',
          thumbnail_url: cases[i],
        })) as typeof fetch;

      const id = `739182739182739184${i}`;
      const res = await getVideoPreview(`https://www.tiktok.com/@testuser/video/${id}`);
      assert.equal(res.state, 'ready');
      assert.equal(res.data?.thumbnailUrl, undefined, `Should strip unsafe URL: ${cases[i]}`);
      assert.equal(res.data?.metadata?.hasThumbnail, false);
    }
  });

  test('Successful TikTok oEmbed result is cached and marks fromCache: true on subsequent read', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return mockJsonResponse({
        title: 'Video en caché',
        author_name: 'Cache Tester',
        author_unique_id: 'cachetester',
        thumbnail_url: 'https://p16-sign.tiktokcdn.com/cache-cover.jpg',
      });
    }) as typeof fetch;

    const url = 'https://www.tiktok.com/@cachetester/video/7391827391827391850';
    const first = await getVideoPreview(url);
    const second = await getVideoPreview(url);

    assert.equal(calls, 1);
    assert.equal(first.data?.metadata?.fromCache, false);
    assert.equal(second.data?.metadata?.fromCache, true);
  });

  test('YouTube and Instagram previews keep working without regressions', async () => {
    globalThis.fetch = (async () =>
      mockJsonResponse({
        title: 'Trujillo en 4K',
        author_name: 'Canal Perú',
        author_url: 'https://www.youtube.com/@canalperu',
        thumbnail_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
      })) as typeof fetch;

    const yt = await getVideoPreview('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.equal(yt.success, true);
    assert.equal(yt.state, 'ready');
    assert.equal(yt.data?.platform, 'youtube');
    assert.equal(yt.data?.authorHandle, 'canalperu');
    assert.equal(yt.data?.metadata?.oembedAvailable, true);

    const ig = await getVideoPreview('https://www.instagram.com/reel/C2xyz12345/');
    assert.equal(ig.success, true);
    assert.equal(ig.state, 'ready');
    assert.equal(ig.data?.platform, 'instagram');
    assert.equal(ig.data?.videoId, 'C2xyz12345');
  });

  test('safeThumbnailUrlSchema accepts signed 700-char TikTok HTTPS URLs and rejects javascript: or >1500 chars', () => {
    const longSignedUrl =
      'https://p16-sign-va.tiktokcdn.com/obj/tos-maliva-p-0068/cover.jpg?x-signature=' +
      'a'.repeat(620);
    assert.ok(longSignedUrl.length >= 690);
    assert.equal(safeThumbnailUrlSchema.safeParse(longSignedUrl).success, true);

    assert.equal(safeThumbnailUrlSchema.safeParse('javascript:alert(1)').success, false);
    assert.equal(
      safeThumbnailUrlSchema.safeParse('https://p16-sign-va.tiktokcdn.com/' + 'x'.repeat(1500))
        .success,
      false
    );
  });

  test('videoAdapter extracts authentic creatorHandle from URL and leaves undefined when absent', () => {
    const withUrlHandle = adaptVideoSubmissionToTikTokVideo({
      id: 'v1',
      userId: 'u1',
      platform: 'tiktok',
      externalVideoId: '7391827391827391860',
      videoUrl: 'https://www.tiktok.com/@explorador_libertad/video/7391827391827391860',
      embedUrl: 'https://www.tiktok.com/player/v1/7391827391827391860',
      thumbnailUrl: null,
      title: 'Huanchaco',
      contentType: 'PLACE',
      category: 'playas',
      status: 'APPROVED',
      internalViewsCount: 0,
      internalSavesCount: 0,
      creatorHandle: null,
      creatorDisplayName: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      places: [],
    });
    assert.equal(withUrlHandle.creatorHandle, 'explorador_libertad');
    assert.equal(withUrlHandle.creator, '@explorador_libertad');

    const withoutAnyHandle = adaptVideoSubmissionToTikTokVideo({
      id: 'v2',
      userId: 'u1',
      platform: 'instagram',
      externalVideoId: 'C2abc123',
      videoUrl: 'https://www.instagram.com/reel/C2abc123/',
      embedUrl: 'https://www.instagram.com/p/C2abc123/embed/captioned/',
      thumbnailUrl: null,
      title: 'Reel sin handle',
      contentType: 'PLACE',
      category: 'cultura',
      status: 'APPROVED',
      internalViewsCount: 0,
      internalSavesCount: 0,
      creatorHandle: null,
      creatorDisplayName: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      places: [],
    });
    assert.equal(withoutAnyHandle.creatorHandle, undefined);
    assert.equal(withoutAnyHandle.creator, 'Creador de contenido');
  });
});
