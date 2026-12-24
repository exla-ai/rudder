// Remote servers that sign in on their own page (checked 2026-11-30: each
// answers with OAuth metadata and registers apps itself), plus a few that
// need no sign-in, and GitHub, whose server takes a personal access token.
export const DIRECTORY = [
  { name: "linear", title: "Linear", url: "https://mcp.linear.app/mcp", about: "Issues, projects and cycles", signin: true },
  { name: "notion", title: "Notion", url: "https://mcp.notion.com/mcp", about: "Pages and databases", signin: true },
  { name: "github", title: "GitHub", url: "https://api.githubcopilot.com/mcp/", about: "Repos, issues and pull requests",
    token: { header: "Authorization", prefix: "Bearer ", label: "Personal access token", link: "https://github.com/settings/personal-access-tokens/new" } },
  { name: "sentry", title: "Sentry", url: "https://mcp.sentry.dev/mcp", about: "Errors and performance", signin: true },
  { name: "vercel", title: "Vercel", url: "https://mcp.vercel.com", about: "Deployments, logs and domains", signin: true },
  { name: "supabase", title: "Supabase", url: "https://mcp.supabase.com/mcp", about: "Databases, auth and storage", signin: true },
  { name: "stripe", title: "Stripe", url: "https://mcp.stripe.com", about: "Payments, customers and billing", signin: true },
  { name: "figma", title: "Figma", url: "https://mcp.figma.com/mcp", about: "Designs and components", signin: true },
  { name: "posthog", title: "PostHog", url: "https://mcp.posthog.com/mcp", about: "Product analytics and flags", signin: true },
  { name: "neon", title: "Neon", url: "https://mcp.neon.tech/mcp", about: "Serverless Postgres", signin: true },
  { name: "atlassian", title: "Atlassian", url: "https://mcp.atlassian.com/v1/mcp", about: "Jira and Confluence", signin: true },
  { name: "context7", title: "Context7", url: "https://mcp.context7.com/mcp", about: "Current docs for any library" },
  { name: "exa", title: "Exa", url: "https://mcp.exa.ai/mcp", about: "Web search made for agents" },
  { name: "huggingface", title: "Hugging Face", url: "https://huggingface.co/mcp", about: "Models, datasets and Spaces" },
  { name: "cloudflare-docs", title: "Cloudflare Docs", url: "https://docs.mcp.cloudflare.com/mcp", about: "Cloudflare's documentation" },
];
