// Import the pinned Worker runtime module without introducing Cloudflare's
// global Fetch types into SvelteKit's browser code.
declare module 'cloudflare:workers' {
	import { CloudflareWorkersModule } from '@cloudflare/workers-types';
	export = CloudflareWorkersModule;
}
