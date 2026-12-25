/** @type {import('next').NextConfig} */
const nextConfig = {
  // Database drivers run on the server only and load native/WASM files, so Next.js should not bundle them.
  serverExternalPackages: ['@electric-sql/pglite', 'pg'],
};
export default nextConfig;
