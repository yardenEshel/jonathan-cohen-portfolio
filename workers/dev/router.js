// Local development only (never deployed): one wrangler process runs both Workers so they share
// the same local D1/R2 state. admin.localhost:8787 -> admin, everything else -> site.
export default {
  fetch(request, env) {
    const host = new URL(request.url).hostname;
    return (host.startsWith("admin.") ? env.ADMIN : env.SITE).fetch(request);
  },
};
