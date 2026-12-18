import { CalendarCheck, Clock, Sparkles } from "lucide-react";
import { Logo } from "@/components/logo";

const POINTS = [
  { icon: Clock, text: "Every lead gets a reply in under a minute, day or night." },
  { icon: Sparkles, text: "The AI asks your questions and only books leads that fit." },
  { icon: CalendarCheck, text: "Calls land on your calendar. You step in whenever you want." },
];

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="grid min-h-screen lg:grid-cols-[1fr_minmax(0,560px)] xl:grid-cols-[1fr_640px]">
      <section
        aria-label="About Lead Automation"
        className="relative hidden overflow-hidden bg-primary p-12 text-primary-foreground lg:flex lg:flex-col lg:justify-between"
      >
        <div className="flex items-center gap-2.5">
          <span className="flex size-9 items-center justify-center rounded-lg bg-white/15">
            <Sparkles className="size-5" aria-hidden />
          </span>
          <span className="font-bold tracking-tight">Lead Automation</span>
        </div>

        <div className="max-w-md">
          <h2 className="text-4xl font-bold leading-tight tracking-tight text-balance">
            Reply to every lead in under a minute.
          </h2>
          <ul className="mt-8 flex flex-col gap-4">
            {POINTS.map(({ icon: Icon, text }) => (
              <li key={text} className="flex items-start gap-3 text-blue-50">
                <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-white/15">
                  <Icon className="size-4" aria-hidden />
                </span>
                {text}
              </li>
            ))}
          </ul>
        </div>

        {/* A sample exchange, so the product explains itself at a glance. */}
        <figure aria-label="Example conversation" className="max-w-md rounded-2xl bg-white/10 p-4 text-sm">
          <div className="flex flex-col gap-2">
            <p className="w-fit max-w-[85%] rounded-2xl rounded-bl-md bg-white px-3.5 py-2 text-slate-900">
              Hi, we&apos;re looking for a 3-bed in Austin. Can someone call me?
            </p>
            <p className="ml-auto w-fit max-w-[85%] rounded-2xl rounded-br-md bg-blue-900/60 px-3.5 py-2">
              Happy to help! What budget are you working with? I can book a call for Tue 9:00 or Wed 2:30.
            </p>
          </div>
          <figcaption className="mt-3 flex items-center gap-1.5 text-xs text-blue-100">
            <Clock className="size-3.5" aria-hidden /> Answered in 6 seconds
          </figcaption>
        </figure>
      </section>

      <div className="flex min-h-screen flex-col items-center justify-center bg-canvas px-4 py-12 sm:px-8">
        <div className="mb-8 lg:hidden">
          <Logo />
        </div>
        <div className="w-full max-w-md">{children}</div>
      </div>
    </main>
  );
}
