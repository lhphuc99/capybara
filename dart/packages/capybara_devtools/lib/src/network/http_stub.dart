/// Without dart:io there is no HttpClient to record.
({void Function() check, void Function() remove}) installHttpOverrides() => (check: () {}, remove: () {});

Future<void> sendRequest(String method, Uri url, Map<String, String> headers, List<int>? body) =>
    throw UnsupportedError('Flutter on the web cannot send requests for Capybara');

bool isIoClient(Object client) => false;
