/// <reference types="vite/client" />

interface ImportMetaEnv {
    /** Where the page sends its calls: `worker` (the page's mode), or `http` (the Docker mode's dev server). */
    readonly VITE_LAB_BACKEND: 'worker' | 'http'
}
