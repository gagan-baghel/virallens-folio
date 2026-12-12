import "./style.css";
export const metadata = {
  title: "Folio · Private document desk",
  description:
    "Ask questions and inspect the original evidence in your private PDF library.",
  icons: { icon: "/folio-icon.svg" },
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
