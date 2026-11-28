import { expect, it } from 'vitest';
import { inferWatchTags } from '../src/watch-tags.ts';

it('maps specific categories and the truncated category names that SimilarSites stores', () => {
  expect(inferWatchTags('video.tw', 'Arts_and_Entertainment/TV_Movies_and_Streaming')).toEqual(['OTT', '娛樂']);
  expect(inferWatchTags('network.example', 'Computers_Electronics_and_Technology/Social_Networks_and_Online_Communities')).toEqual([
    '社群',
  ]);
  expect(inferWatchTags('games.jp', 'Games/Video_Games_Consoles_and_Accessories')).toEqual(['遊戲']);
});

it('uses strong local hints and does not invent a subject without evidence', () => {
  expect(inferWatchTags('weather.gov.tw', 'Computers_Electronics_and_Technology')).toEqual(['公家']);
  expect(inferWatchTags('hospital.gov.tw', 'Health/Health')).toEqual(['健康', '公家']);
  expect(inferWatchTags('legal.example', 'Law_and_Government/Government', '植根法律網')).toEqual(['法律']);
  expect(inferWatchTags('school.edu.tw')).toEqual(['教育']);
  expect(inferWatchTags('unknown.tw')).toEqual(['其他']);
});
