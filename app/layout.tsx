import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Hoops Desk',
  description: 'An AI assistant for youth basketball program staff',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
