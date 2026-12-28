## Fixed

- Writing with an input method such as Pinyin in a table in a Doc no longer spoils the next cell. In Safari the first word written in an empty cell took words of the next cell along, and saved them there; in any browser this could happen when a word was begun right after the one before. What is being composed is now also drawn in its own cell. At the end of a cell it stood outside, and pushed the cells after it away.
- A cell of a table that is bold or code all through stays one cell while you write in it. It was drawn as two or three.
