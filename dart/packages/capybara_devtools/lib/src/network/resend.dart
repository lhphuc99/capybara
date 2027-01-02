import 'dart:async';
import 'dart:convert';
import 'dart:math';

import '../core/client.dart';
import 'http_stub.dart' if (dart.library.io) 'http_io.dart';
import 'recorder.dart';

/// Sends a request again, as it was or edited, when someone asks for it in Capybara. Its name tells Capybara the app can.
final class ResendPlugin extends CapybaraPlugin {
  @override
  String get name => 'resend';

  @override
  Map<String, CommandHandler> get commands => {'send': _send};

  Map<String, Object?> _send(Object? params) {
    final given = (params as Map).cast<String, Object?>();
    final url = Uri.parse(given['url']! as String);
    if (!url.isScheme('http') && !url.isScheme('https')) {
      throw const FormatException('Give the whole address: an app has no origin of its own');
    }
    final headers = {...(given['headers'] as Map? ?? const {}).cast<String, String>()};
    List<int>? body;
    if (given['body'] case final String text) body = utf8.encode(text);
    if (given['form'] case final List<Object?> fields) {
      final boundary = 'capybara-${Random().nextInt(1 << 32).toRadixString(36)}${Random().nextInt(1 << 32)}';
      headers['content-type'] = 'multipart/form-data; boundary=$boundary';
      body = utf8.encode(
        [
          for (final field in fields.cast<List<Object?>>())
            '--$boundary\r\ncontent-disposition: form-data; name="${_quoted('${field[0]}')}"\r\n\r\n${field[1]}\r\n',
          '--$boundary--\r\n',
        ].join(),
      );
    }
    void send() =>
        unawaited(sendRequest('${given['method'] ?? 'GET'}', url, headers, body).then((_) {}, onError: (_, _) {}));
    final recorder = activeRecorder;
    if (recorder == null) {
      send();
      return const {};
    }
    return {'id': ?recorder.claim(send, of: given['of'] as String?)};
  }

  /// As browsers write a field's name.
  static String _quoted(String name) => name.replaceAll('"', '%22').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}
