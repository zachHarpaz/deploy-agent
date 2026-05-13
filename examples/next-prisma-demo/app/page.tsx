export default async function Home() {
  return (
    <main className="shell">
      <section className="panel">
        <p className="eyebrow">DeployAgent demo</p>
        <h1>Next.js + Prisma + Postgres</h1>
        <p>
          This tiny app exists to test the full deployment loop: detect Prisma, provision Neon,
          sync <code>DATABASE_URL</code>, deploy to Vercel, and verify the result.
        </p>
        <div className="actions">
          <a href="/api/health">Health</a>
          <a href="/api/todos">Todos API</a>
        </div>
      </section>
    </main>
  );
}
