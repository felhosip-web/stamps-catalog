declare module 'sql.js' {
  interface SqlJsModule {
    Database: new (data?: Uint8Array) => any;
  }
  interface SqlJsConfig {
    locateFile?: (file: string, prefix: string) => string;
  }
  function initSqlJs(config?: SqlJsConfig): Promise<SqlJsModule>;
  export default initSqlJs;
}

declare module 'sql.js/dist/sql-wasm-browser.wasm?url' {
  const assetUrl: string;
  export default assetUrl;
}
