"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useSession, signOut } from "next-auth/react";
import { useState, useEffect } from "react";
import { Menu, X, User, LogOut, Settings, Calendar, Store } from "lucide-react";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { GlobalSearch } from "./global-search";
import { ThemeToggle } from "@/components/ui/theme-toggle";
import { ListEventCtaLink } from "@/components/list-your-event/list-event-cta";

export function Header() {
  const { data: session, status } = useSession();
  const pathname = usePathname();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 10);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  const navigation = [
    { name: "Events", href: "/events" },
    { name: "Venues", href: "/venues" },
    { name: "Vendors", href: "/vendors" },
    { name: "Promoters", href: "/promoters" },
    { name: "Performers", href: "/performers" },
    { name: "Blog", href: "/blog" },
    { name: "Help", href: "/help" },
  ];

  const userNavigation = [
    { name: "Dashboard", href: "/dashboard", icon: Calendar },
    { name: "Favorites", href: "/dashboard/favorites", icon: Store },
    { name: "Settings", href: "/dashboard/settings", icon: Settings },
  ];

  return (
    <header
      className={`bg-card border-b border-border transition-shadow ${scrolled ? "shadow-sm" : ""}`}
    >
      {/* Skip navigation link for accessibility */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:px-4 focus:py-2 focus:bg-secondary focus:text-secondary-foreground focus:rounded-md focus:outline-none focus:ring-2 focus:ring-royal focus:ring-offset-2"
      >
        Skip to main content
      </a>
      <nav className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        {/* OPE-1920 — the row's natural one-line width (name 188 + links and
            CTA ~649 + search/theme/auth ~302, measured 2026-12-27) only fits
            the 1216 px content row at xl. Below xl the links and the CTA live
            in the menu button; search, theme and auth stay from md. Nothing
            in the row may wrap: a wrapped name spilled out of the 64 px bar. */}
        <div className="flex h-16 justify-between items-center gap-4">
          <div className="flex items-center shrink-0">
            <Link href="/" className="flex items-center space-x-2">
              <span className="text-xl font-bold text-navy whitespace-nowrap">
                Meet Me at the Fair
              </span>
            </Link>
          </div>

          <div className="hidden xl:flex xl:items-center xl:gap-3">
            {navigation.map((item) => {
              const isActive = pathname === item.href || pathname.startsWith(item.href + "/");
              if (item.href === "/events") {
                return (
                  <div key={item.name} className="relative group">
                    <Link
                      href={item.href}
                      aria-current={isActive ? "page" : undefined}
                      className={`font-medium whitespace-nowrap transition-colors ${isActive ? "text-royal" : "text-muted-foreground hover:text-foreground"}`}
                    >
                      {item.name}
                    </Link>
                    <div className="absolute left-0 top-full pt-2 hidden group-hover:block group-focus-within:block z-50">
                      <div className="bg-card rounded-lg shadow-lg border border-border py-1 min-w-[160px]">
                        <Link
                          href="/events"
                          className="block px-4 py-2 text-sm text-foreground hover:bg-muted"
                        >
                          Upcoming Events
                        </Link>
                        <Link
                          href="/events/past"
                          className="block px-4 py-2 text-sm text-foreground hover:bg-muted"
                        >
                          Past Events
                        </Link>
                        <Link
                          href="/events/all"
                          className="block px-4 py-2 text-sm text-foreground hover:bg-muted"
                        >
                          All Events
                        </Link>
                      </div>
                    </div>
                  </div>
                );
              }
              return (
                <Link
                  key={item.name}
                  href={item.href}
                  aria-current={isActive ? "page" : undefined}
                  className={`font-medium whitespace-nowrap transition-colors ${isActive ? "text-royal" : "text-muted-foreground hover:text-foreground"}`}
                >
                  {item.name}
                </Link>
              );
            })}
            {/* OPE-1559 (John, 2026-11-02) — the free-listing CTA, promoted from
                the footer into the primary nav. */}
            <ListEventCtaLink
              placement="nav_desktop"
              className="inline-flex whitespace-nowrap rounded-lg bg-royal px-3 py-1.5 text-sm font-semibold text-white transition-colors hover:bg-navy"
            >
              List your event free
            </ListEventCtaLink>
          </div>

          <div className="hidden md:flex md:items-center md:gap-3 md:ml-auto xl:ml-0 shrink-0">
            <GlobalSearch />
            {/* PR 4 (2026-06-07) — theme toggle next to search.
                IconButton size="md" (40×40) matches the GlobalSearch
                trigger so visual alignment stays consistent. */}
            <ThemeToggle />
            {status === "loading" ? (
              <div className="h-8 w-20 bg-muted rounded animate-pulse" />
            ) : session ? (
              <div className="relative">
                <button
                  onClick={() => setUserMenuOpen(!userMenuOpen)}
                  aria-label={`Account menu for ${session.user.name || session.user.email}${
                    session.user.role === "ADMIN"
                      ? ", Admin"
                      : session.user.role === "PROMOTER"
                        ? ", Promoter"
                        : session.user.role === "VENDOR"
                          ? ", Vendor"
                          : ""
                  }`}
                  className="flex items-center space-x-2 text-foreground hover:text-foreground"
                >
                  <div className="w-8 h-8 rounded-full bg-brand-blue-light flex items-center justify-center">
                    {session.user.image ? (
                      // IMG-followup (2026-06-07) — width/height reserve
                      // intrinsic layout space so the avatar load can't
                      // shift surrounding header content (CLS exposure).
                      // Stays a plain <img> instead of Next/Image because
                      // OAuth hosts (Google, Facebook) are foreign and
                      // bypass cdn-cgi/image transforms anyway; routing
                      // them through next/image would only emit a wasted
                      // identical-URL srcSet.
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={session.user.image}
                        alt={`${session.user.name || "User"} profile picture`}
                        width={32}
                        height={32}
                        loading="lazy"
                        decoding="async"
                        className="w-8 h-8 rounded-full"
                      />
                    ) : (
                      <User className="w-4 h-4 text-royal" />
                    )}
                  </div>
                  {/* OPE-1920 — the name only fits while the links are in
                      the menu button (md to xl); from xl it moves into the
                      dropdown below. */}
                  <span className="font-medium whitespace-nowrap max-w-[10rem] truncate xl:hidden">
                    {session.user.name || session.user.email}
                  </span>
                  {session.user.role !== "USER" && (
                    <span
                      className={`hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold ${
                        session.user.role === "ADMIN"
                          ? "bg-terracotta-light text-stone-900"
                          : session.user.role === "PROMOTER"
                            ? "bg-amber-light text-amber-bg-fg"
                            : "bg-sage-50 text-sage-700"
                      }`}
                      aria-label={`Account role: ${session.user.role.toLowerCase()}`}
                    >
                      {session.user.role === "ADMIN"
                        ? "Admin"
                        : session.user.role === "PROMOTER"
                          ? "Promoter"
                          : "Vendor"}
                    </span>
                  )}
                </button>

                {userMenuOpen && (
                  <div className="absolute right-0 mt-2 w-48 bg-card rounded-lg shadow-lg border border-border py-1 z-50">
                    <p className="px-4 py-2 text-sm font-medium text-foreground truncate border-b border-border">
                      {session.user.name || session.user.email}
                    </p>
                    {userNavigation.map((item) => (
                      <Link
                        key={item.name}
                        href={item.href}
                        className="flex items-center px-4 py-2 text-sm text-foreground hover:bg-muted"
                        onClick={() => setUserMenuOpen(false)}
                      >
                        <item.icon className="w-4 h-4 mr-2" />
                        {item.name}
                      </Link>
                    ))}
                    {/* Role-gated nav items now honor the multi-role
                        session.user.roles array (drizzle/0089). A
                        dual-role user (e.g., VENDOR + PROMOTER) sees
                        BOTH dashboard links simultaneously, no
                        switcher. ADMIN is mutually-exclusive in
                        practice — but if an admin ever held VENDOR or
                        PROMOTER additionally, all three would render. */}
                    {session.user.roles?.includes("ADMIN") && (
                      <Link
                        href="/admin"
                        className="flex items-center px-4 py-2 text-sm text-foreground hover:bg-muted"
                        onClick={() => setUserMenuOpen(false)}
                      >
                        <Calendar className="w-4 h-4 mr-2" />
                        Admin Panel
                      </Link>
                    )}
                    {session.user.roles?.includes("PROMOTER") && (
                      <Link
                        href="/promoter/events"
                        className="flex items-center px-4 py-2 text-sm text-foreground hover:bg-muted"
                        onClick={() => setUserMenuOpen(false)}
                      >
                        <Calendar className="w-4 h-4 mr-2" />
                        My Events
                      </Link>
                    )}
                    {session.user.roles?.includes("VENDOR") && (
                      <Link
                        href="/vendor/profile"
                        className="flex items-center px-4 py-2 text-sm text-foreground hover:bg-muted"
                        onClick={() => setUserMenuOpen(false)}
                      >
                        <Store className="w-4 h-4 mr-2" />
                        Vendor Profile
                      </Link>
                    )}
                    <hr className="my-1" />
                    <button
                      onClick={() => signOut()}
                      className="flex items-center w-full px-4 py-2 text-sm text-destructive hover:bg-muted"
                    >
                      <LogOut className="w-4 h-4 mr-2" />
                      Sign Out
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="flex items-center gap-3">
                <Link href="/login">
                  <Button variant="ghost" className="whitespace-nowrap">
                    Sign In
                  </Button>
                </Link>
                <Link href="/register">
                  <Button className="whitespace-nowrap">Get Started</Button>
                </Link>
              </div>
            )}
          </div>

          <div className="xl:hidden">
            {/* U7 (2026-06-07) — migrated to IconButton primitive so the
                hit-area floor (min 40×40 at size="md") is enforced at the
                type level and the required-aria-label prop guarantees a
                WCAG 4.1.2 name even if a future refactor strips the prop.
                Dynamic aria-label still works at runtime. -mr-2 keeps the
                prior visual alignment against the viewport edge. */}
            <IconButton
              size="md"
              onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
              icon={mobileMenuOpen ? <X className="w-6 h-6" /> : <Menu className="w-6 h-6" />}
              aria-label={mobileMenuOpen ? "Close menu" : "Open menu"}
              className="-mr-2"
            />
          </div>
        </div>

        {mobileMenuOpen && (
          <div className="xl:hidden py-4 border-t border-border">
            <div className="space-y-2">
              {/* OPE-1559 — first item in the mobile menu. */}
              <ListEventCtaLink
                placement="nav_mobile"
                className="block px-3 py-2 rounded-lg bg-royal font-semibold text-white hover:bg-navy"
                onClick={() => setMobileMenuOpen(false)}
              >
                List your event free
              </ListEventCtaLink>
              {navigation.map((item) => {
                const isActive = pathname === item.href || pathname.startsWith(item.href + "/");
                return (
                  <div key={item.name}>
                    <Link
                      href={item.href}
                      aria-current={isActive ? "page" : undefined}
                      className={`block px-3 py-2 rounded-lg ${isActive ? "text-royal bg-brand-blue-light font-medium" : "text-muted-foreground hover:text-foreground hover:bg-muted"}`}
                      onClick={() => setMobileMenuOpen(false)}
                    >
                      {item.name}
                    </Link>
                    {item.href === "/events" && (
                      <Link
                        href="/events/past"
                        className="block px-6 py-1.5 text-sm text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg"
                        onClick={() => setMobileMenuOpen(false)}
                      >
                        Past Events
                      </Link>
                    )}
                  </div>
                );
              })}
              {!session && (
                <div className="md:hidden">
                  <Link
                    href="/login"
                    className="block px-3 py-2 text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg"
                    onClick={() => setMobileMenuOpen(false)}
                  >
                    Sign In
                  </Link>
                  <Link
                    href="/register"
                    className="block px-3 py-2 text-royal hover:text-navy hover:bg-brand-blue-light rounded-lg font-medium"
                    onClick={() => setMobileMenuOpen(false)}
                  >
                    Get Started
                  </Link>
                </div>
              )}
            </div>
          </div>
        )}
      </nav>
    </header>
  );
}
