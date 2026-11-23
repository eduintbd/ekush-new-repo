// Any /api/partner path that is not a real endpoint. Answers in the API's own
// JSON shape; without this Next serves the app's HTML not-found page, which
// tells a caller on api.ekushwml.com that a web application lives behind it.

export const dynamic = "force-dynamic";

function notFound(): Response {
  return Response.json(
    { ok: false, error: { code: "not_found", message: "Not found." } },
    { status: 404 },
  );
}

export const GET = notFound;
export const POST = notFound;
export const PUT = notFound;
export const PATCH = notFound;
export const DELETE = notFound;
