import { Logo } from "@/components/logo";

/** Full-page flows outside the app shell: picking a workspace and onboarding. */
export default function SetupLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-screen bg-canvas px-4 pb-16 pt-6 sm:px-6">
      <div className="mx-auto mb-8 max-w-4xl">
        <Logo />
      </div>
      {children}
    </main>
  );
}
