import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { publicProgramBadges } from "@takemetothefair/db-schema";
import { ProgramMembershipBadges } from "../ProgramMembershipBadges";

const MEMBER_URL = "https://www.mainemade.com/members/dyeing-by-design";

describe("publicProgramBadges (OPE-1745)", () => {
  it("returns a badge for an active membership, linked to member_url", () => {
    expect(
      publicProgramBadges([{ program: "maine_made", status: "active", memberUrl: MEMBER_URL }])
    ).toEqual([{ program: "maine_made", name: "Maine Made", href: MEMBER_URL }]);
  });

  it("falls back to the program home page when member_url is missing or not http(s)", () => {
    for (const memberUrl of [null, "", "javascript:alert(1)", "not a url"]) {
      const [badge] = publicProgramBadges([{ program: "maine_made", status: "active", memberUrl }]);
      expect(badge.href).toBe("https://www.mainemade.com/");
    }
  });

  it("returns nothing for lapsed or unverified memberships", () => {
    expect(
      publicProgramBadges([
        { program: "maine_made", status: "lapsed", memberUrl: MEMBER_URL },
        { program: "maine_made", status: "unverified", memberUrl: MEMBER_URL },
      ])
    ).toEqual([]);
  });

  it("returns nothing for a program outside the allowlist", () => {
    expect(
      publicProgramBadges([{ program: "mainemade", status: "active", memberUrl: MEMBER_URL }])
    ).toEqual([]);
  });
});

describe("ProgramMembershipBadges (OPE-1745)", () => {
  it("renders nothing when there are no badges", () => {
    const { container } = render(<ProgramMembershipBadges badges={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders a text-only 'Maine Made member' link with rel=noopener and no logo by default", () => {
    const badges = publicProgramBadges([
      { program: "maine_made", status: "active", memberUrl: MEMBER_URL },
    ]);
    const { container } = render(<ProgramMembershipBadges badges={badges} />);
    const link = container.querySelector("a");
    expect(link).not.toBeNull();
    expect(link!.getAttribute("href")).toBe(MEMBER_URL);
    expect(link!.getAttribute("rel")).toContain("noopener");
    expect(link!.textContent).toContain("Maine Made member");
    expect(container.querySelector("img")).toBeNull();
  });

  it("renders nothing end-to-end for a lapsed membership", () => {
    const badges = publicProgramBadges([
      { program: "maine_made", status: "lapsed", memberUrl: MEMBER_URL },
    ]);
    const { container } = render(<ProgramMembershipBadges badges={badges} />);
    expect(container.firstChild).toBeNull();
  });

  it("logo slot (option B, off by default) renders a sized img with alt text when passed", () => {
    const badges = publicProgramBadges([
      { program: "maine_made", status: "active", memberUrl: null },
    ]);
    const { container } = render(
      <ProgramMembershipBadges
        badges={badges}
        logos={{
          maine_made: {
            src: "/cdn-cgi/image/height=32,format=auto,quality=80,onerror=redirect/x.png",
            alt: "Maine Made",
            width: 48,
            height: 16,
          },
        }}
      />
    );
    const img = container.querySelector("img")!;
    expect(img.getAttribute("alt")).toBe("Maine Made");
    expect(img.getAttribute("width")).toBe("48");
    expect(img.getAttribute("height")).toBe("16");
  });
});
