import { describe, expect, it } from '@jest/globals';
import { filterableFieldNames } from '../vectorSearchQuery.js';

describe('filterableFieldNames', () => {
  it('excludes select:false fields and keeps _id', () => {
    const names = filterableFieldNames({
      title: { type: 'String' },
      secret: { type: 'String', select: false },
      tags: [{ type: 'String' }],
    });
    expect(names).toEqual(['_id', 'title', 'tags']);
  });
});
