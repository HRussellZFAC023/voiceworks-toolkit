import { test, expect, helpers, TEST_WORKS } from './fixtures';

test('switches native captions through the host player', async ({ injectedPage: page }) => {
  const tracks = [1, 2, 3].map(n => ({
    type: 'audio', subtitles: [], workTitle: 'Test', work_id: 1052162, title: 'Track 0' + n + '.mp3', hash: 'mock_hash_audio_' + n,
    mediaStreamUrl: 'https://example.com/' + n + '.mp3', duration: 30,
    work: { id: 1052162, source_id: 'RJ01052162', source_type: 'DLSITE' },
  }));
  const lyrics = ['Track 01', 'Track 02', 'Track 03', 'Track 03 alternate'].map((title, i) => ({
    type: 'text', title: title + '.lrc', hash: 'lyrics-' + i, duration: 30,
    mediaStreamUrl: 'https://example.com/' + i + '.lrc',
  }));
  await page.route(/\/api\/(?:tracks\/|work\/[^/]+\/tracks)/, route => route.fulfill({ json: [...tracks, ...lyrics] }));
  await page.route('https://example.com/*.lrc*', route => {
    const n = Number(new URL(route.request().url()).pathname[1]);
    return route.fulfill({ contentType: 'text/plain; charset=utf-8', body: '[00:00.00]' + ['一番の字幕', '二番の字幕', '三番の字幕', '変更後の字幕'][n] + '\n[00:29.00]おわり\n' });
  });
  await helpers.gotoWork(page, TEST_WORKS.WITH_SUBTITLES);
  await page.getByText('Track 02.mp3', { exact: true }).first().click();
  const player = page.locator('.audio-player:visible').first();
  const audio = page.locator('audio').first();
  await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.currentTime)).toBeGreaterThan(0.5);
  await expect(player.locator('.learner-jp')).toHaveText('二番の字幕');
  await player.getByText('skip_next',{ exact: true }).click();
  await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.currentSrc)).toContain('3.mp3');
  await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.currentTime)).toBeGreaterThan(0.5);
  await expect(player.locator('.learner-jp')).toHaveText('三番の字幕');
  await player.getByTitle('More',{ exact: true }).click();
  await page.getByText('subtitles',{ exact: true }).filter({ visible: true }).last().click();
  await page.locator('.q-dialog .q-select:visible').last().click();
  await page.locator('.q-menu').getByText('Track 03 alternate.lrc',{ exact: true }).click();
  await page.locator('.q-dialog button:visible').filter({hasText: /useThis|use this|使用|適用/i}).last().click();
  await expect(player.locator('.learner-jp')).toHaveText('変更後の字幕');
});
