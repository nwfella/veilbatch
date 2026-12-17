/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_DEV_BURNER_KEY?: string;
  readonly VITE_RPC_URL?: string;
  readonly VITE_SEPOLIA_RPC_URL?: string;
  readonly VITE_VEILBATCH?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
