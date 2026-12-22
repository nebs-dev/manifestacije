import { redirect } from "next/navigation";

// There is no organizer index page; /organizatori/[slug] is the real listing.
// 307 (temporary) on purpose, see app/kategorije/page.tsx.
export default function OrganizersIndexRedirect(): never {
  redirect("/eventi");
}
