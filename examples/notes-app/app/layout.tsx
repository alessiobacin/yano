export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="it">
      <body style={{ fontFamily: "sans-serif", maxWidth: 520, margin: "40px auto" }}>{children}</body>
    </html>
  );
}
