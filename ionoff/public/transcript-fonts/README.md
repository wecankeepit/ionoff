Fonts for the transcript PDF (`src/lib/transcriptPdf.ts`). They are fetched only when someone presses the PDF button.

- `Inter_*.ttf`: Inter 4 from `@expo-google-fonts/inter` 0.4.3, resaved with fontTools: all characters kept, layout
  features and hinting dropped, and every glyph padded to 4 bytes. Without the padding, pdf-lib's font subsetting
  loses most letters of Inter.
- `DejaVuSans*.ttf`: unchanged, from `dejavu-fonts-ttf` 2.37.3. Code, and symbols that Inter lacks.
