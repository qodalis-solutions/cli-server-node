export { BrowserPool, DEFAULT_SETTINGS, PAGE_SIZES, INSTALL_HELP, type PdfSettings } from './browser';
export { createPdfExporter, createPngExporter, PNG_WIDTH, PNG_HEIGHT, PNG_SCALE } from './exporters';
/** The plugin's entry point (`builder.addPlugin(pdfPluginEntry)`): adds the `pdf` and `png` exporters to the reports plugin. */
export * as pdfPluginEntry from './plugin';
