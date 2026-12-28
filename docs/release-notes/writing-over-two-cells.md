## Fixed

- Writing or pasting over a selection that goes from one cell of a table in a Doc into the next no longer loses the new text. When the selection began right after the last letter of a cell, the new text was gone and the next letter went into the wrong cell. Now it stays in the cell where the selection begins, and one undo brings everything back. This holds for input methods such as Pinyin too: they left letters behind, or put them in the wrong cell, whichever letter such a selection began at.
