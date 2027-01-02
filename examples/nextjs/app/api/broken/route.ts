function readCart(): string[] {
  throw new Error('The cart service sent something that is not a cart');
}

export function GET() {
  return Response.json(readCart());
}
