package example

class PartnerServiceTest extends munit.FunSuite:
  test("task contract"):
    assertEquals(PartnerService().total(2), 2)
