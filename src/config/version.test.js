import { describe, it, expect } from 'vitest';
import { leerVersion } from './version.js';

describe('leerVersion', () => {
  it('Railway con git: la variable gana', () => {
    expect(leerVersion({ RAILWAY_GIT_COMMIT_SHA: 'abc1234def' }, () => 'ffff000')).toBe('abc1234def');
  });
  it('deploy del CI (railway up): el archivo .version', () => {
    expect(leerVersion({}, () => '80301bb15ae4d4d36abcfd8420babf6522f16128\n')).toBe('80301bb15ae4d4d36abcfd8420babf6522f16128');
  });
  it('local (sin archivo) o basura: null', () => {
    expect(leerVersion({}, () => { throw new Error('ENOENT'); })).toBeNull();
    expect(leerVersion({}, () => 'hola mundo')).toBeNull();
  });
});
