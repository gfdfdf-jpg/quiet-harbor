package example

class OrderServiceTest extends munit.FunSuite:
  test("task contract"):
    assertEquals(OrderService().total(2), 2)
